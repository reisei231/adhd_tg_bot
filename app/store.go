package app

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

// Работа с D1 (SQLite). На бесплатном тарифе за один вызов воркера можно сделать
// не больше 50 запросов к базе, поэтому вставки и обновления по возможности пачками.

type Store struct{ DB *sql.DB }

type UserRow struct {
	ChatID    int64
	FirstName string
	TZOffset  int // минуты от UTC
	DigestMin int
}

func (u UserRow) Loc() *time.Location { return time.FixedZone("", u.TZOffset*60) }

type Item struct {
	ID          int64
	ChatID      int64
	Type        string
	Title       string
	Start       *time.Time // UTC
	AllDay      bool
	DurationMin *int
	TravelMin   *int
	Recurrence  string
	Status      string
}

type Reminder struct {
	ID      int64
	ItemID  int64
	ChatID  int64
	OccAt   int64
	FireAt  int64
	Kind    string
	Attempt int
}

// DueReminder — напоминание вместе с данными записи и пользователя.
type DueReminder struct {
	Reminder
	Item     Item
	TZOffset int
}

func (s *Store) SeenUpdate(ctx context.Context, id int64, now time.Time) (bool, error) {
	res, err := s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO updates (update_id, at) VALUES (?, ?)`, id, now.Unix())
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 0, err
}

func (s *Store) EnsureUser(ctx context.Context, chatID int64, name string, now time.Time) (UserRow, error) {
	if _, err := s.DB.ExecContext(ctx,
		`INSERT OR IGNORE INTO users (chat_id, first_name, created_at) VALUES (?, ?, ?)`,
		chatID, name, now.Unix()); err != nil {
		return UserRow{}, err
	}
	return s.User(ctx, chatID)
}

func (s *Store) User(ctx context.Context, chatID int64) (UserRow, error) {
	u := UserRow{ChatID: chatID}
	var name sql.NullString
	err := s.DB.QueryRowContext(ctx,
		`SELECT first_name, tz_offset_min, digest_min FROM users WHERE chat_id = ?`, chatID).
		Scan(&name, &u.TZOffset, &u.DigestMin)
	u.FirstName = name.String
	return u, err
}

func (s *Store) SetTZ(ctx context.Context, chatID int64, offsetMin int) error {
	_, err := s.DB.ExecContext(ctx, `UPDATE users SET tz_offset_min = ? WHERE chat_id = ?`, offsetMin, chatID)
	return err
}

// UsersForDigest — пользователи, у которых сейчас (по их времени) минута утренней сводки.
func (s *Store) UsersForDigest(ctx context.Context, utcMinuteOfDay int) ([]UserRow, error) {
	rows, err := s.DB.QueryContext(ctx,
		`SELECT chat_id, tz_offset_min, digest_min FROM users
		 WHERE digest_min >= 0 AND ((? + tz_offset_min) % 1440 + 1440) % 1440 = digest_min`, utcMinuteOfDay)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []UserRow
	for rows.Next() {
		var u UserRow
		if err := rows.Scan(&u.ChatID, &u.TZOffset, &u.DigestMin); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

const itemCols = `id, chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status`

type scanner interface{ Scan(...any) error }

func scanItem(r scanner, extra ...any) (Item, error) {
	var it Item
	var start, dur, travel sql.NullInt64
	var rec sql.NullString
	var allDay int64
	dest := append([]any{&it.ID, &it.ChatID, &it.Type, &it.Title, &start, &allDay, &dur, &travel, &rec, &it.Status}, extra...)
	if err := r.Scan(dest...); err != nil {
		return it, err
	}
	if start.Valid {
		t := time.Unix(start.Int64, 0).UTC()
		it.Start = &t
	}
	if dur.Valid {
		v := int(dur.Int64)
		it.DurationMin = &v
	}
	if travel.Valid {
		v := int(travel.Int64)
		it.TravelMin = &v
	}
	it.AllDay = allDay != 0
	it.Recurrence = rec.String
	return it, nil
}

func nullTime(t *time.Time) any {
	if t == nil {
		return nil
	}
	return t.Unix()
}

func nullInt(v *int) any {
	if v == nil {
		return nil
	}
	return *v
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (s *Store) CreateItem(ctx context.Context, it *Item, now time.Time) error {
	res, err := s.DB.ExecContext(ctx,
		`INSERT INTO items (chat_id, type, title, start_at, all_day, duration_min, travel_min, recurrence, status, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
		it.ChatID, it.Type, it.Title, nullTime(it.Start), b2i(it.AllDay), nullInt(it.DurationMin), nullInt(it.TravelMin), nullStr(it.Recurrence), now.Unix())
	if err != nil {
		return err
	}
	it.Status = "active"
	it.ID, err = res.LastInsertId()
	return err
}

func (s *Store) UpdateItem(ctx context.Context, it *Item) error {
	_, err := s.DB.ExecContext(ctx,
		`UPDATE items SET type = ?, title = ?, start_at = ?, all_day = ?, duration_min = ?, travel_min = ?, recurrence = ?, status = ?
		 WHERE id = ? AND chat_id = ?`,
		it.Type, it.Title, nullTime(it.Start), b2i(it.AllDay), nullInt(it.DurationMin), nullInt(it.TravelMin), nullStr(it.Recurrence), it.Status,
		it.ID, it.ChatID)
	return err
}

func (s *Store) SetStatus(ctx context.Context, chatID, id int64, status string) error {
	_, err := s.DB.ExecContext(ctx, `UPDATE items SET status = ? WHERE id = ? AND chat_id = ?`, status, id, chatID)
	return err
}

func (s *Store) GetItem(ctx context.Context, chatID, id int64) (Item, error) {
	return scanItem(s.DB.QueryRowContext(ctx, `SELECT `+itemCols+` FROM items WHERE id = ? AND chat_id = ?`, id, chatID))
}

func (s *Store) queryItems(ctx context.Context, q string, args ...any) ([]Item, error) {
	rows, err := s.DB.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Item
	for rows.Next() {
		it, err := scanItem(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

// ItemsBetween — активные записи с началом в [from, to).
func (s *Store) ItemsBetween(ctx context.Context, chatID int64, from, to time.Time) ([]Item, error) {
	return s.queryItems(ctx, `SELECT `+itemCols+` FROM items
		WHERE chat_id = ? AND status = 'active' AND start_at >= ? AND start_at < ?
		ORDER BY start_at LIMIT 100`, chatID, from.Unix(), to.Unix())
}

// Upcoming — записи, которые нейросеть видит как контекст для правок.
func (s *Store) Upcoming(ctx context.Context, chatID int64, now time.Time, limit int) ([]Item, error) {
	return s.queryItems(ctx, `SELECT `+itemCols+` FROM items
		WHERE chat_id = ? AND status = 'active' AND (start_at IS NULL OR start_at >= ?)
		ORDER BY start_at IS NULL, start_at, id DESC LIMIT ?`, chatID, now.Add(-24*time.Hour).Unix(), limit)
}

// Inbox — записи без даты нужного типа.
func (s *Store) Inbox(ctx context.Context, chatID int64, typ string) ([]Item, error) {
	return s.queryItems(ctx, `SELECT `+itemCols+` FROM items
		WHERE chat_id = ? AND status = 'active' AND type = ? AND start_at IS NULL
		ORDER BY id LIMIT 100`, chatID, typ)
}

// AddReminders вставляет напоминания пачками (один SQL-запрос на 15 штук).
func (s *Store) AddReminders(ctx context.Context, rs []Reminder) error {
	const per = 15 // 6 параметров на строку, в D1 максимум 100 параметров
	for i := 0; i < len(rs); i += per {
		chunk := rs[i:min(i+per, len(rs))]
		var sb strings.Builder
		sb.WriteString(`INSERT INTO reminders (item_id, chat_id, occ_at, fire_at, kind, attempt) VALUES `)
		args := make([]any, 0, len(chunk)*6)
		for j, r := range chunk {
			if j > 0 {
				sb.WriteString(", ")
			}
			sb.WriteString("(?, ?, ?, ?, ?, ?)")
			args = append(args, r.ItemID, r.ChatID, r.OccAt, r.FireAt, r.Kind, r.Attempt)
		}
		if _, err := s.DB.ExecContext(ctx, sb.String(), args...); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) GetReminder(ctx context.Context, chatID, id int64) (Reminder, error) {
	var r Reminder
	err := s.DB.QueryRowContext(ctx,
		`SELECT id, item_id, chat_id, occ_at, fire_at, kind, attempt FROM reminders WHERE id = ? AND chat_id = ?`, id, chatID).
		Scan(&r.ID, &r.ItemID, &r.ChatID, &r.OccAt, &r.FireAt, &r.Kind, &r.Attempt)
	return r, err
}

// CancelOccurrence удаляет неотправленные напоминания одного повтора записи.
func (s *Store) CancelOccurrence(ctx context.Context, itemID, occAt int64) error {
	_, err := s.DB.ExecContext(ctx, `DELETE FROM reminders WHERE item_id = ? AND occ_at = ? AND sent = 0`, itemID, occAt)
	return err
}

// CancelAll удаляет все неотправленные напоминания записи.
func (s *Store) CancelAll(ctx context.Context, itemID int64) error {
	_, err := s.DB.ExecContext(ctx, `DELETE FROM reminders WHERE item_id = ? AND sent = 0`, itemID)
	return err
}

// Due — наступившие напоминания по активным записям.
func (s *Store) Due(ctx context.Context, now time.Time, limit int) ([]DueReminder, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT
			i.id, i.chat_id, i.type, i.title, i.start_at, i.all_day, i.duration_min, i.travel_min, i.recurrence, i.status,
			r.id, r.item_id, r.chat_id, r.occ_at, r.fire_at, r.kind, r.attempt, u.tz_offset_min
		FROM reminders r
		JOIN items i ON i.id = r.item_id
		JOIN users u ON u.chat_id = r.chat_id
		WHERE r.sent = 0 AND r.fire_at <= ?
		ORDER BY r.fire_at LIMIT ?`, now.Unix(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []DueReminder
	for rows.Next() {
		var d DueReminder
		it, err := scanItem(rows, &d.ID, &d.ItemID, &d.ChatID, &d.OccAt, &d.FireAt, &d.Kind, &d.Attempt, &d.TZOffset)
		if err != nil {
			return nil, err
		}
		d.Item = it
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) MarkSent(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	_, err := s.DB.ExecContext(ctx, `UPDATE reminders SET sent = 1 WHERE id IN (?`+strings.Repeat(", ?", len(ids)-1)+`)`, args...)
	return err
}

// Cleanup удаляет старые служебные записи, чтобы база не росла.
func (s *Store) Cleanup(ctx context.Context, now time.Time) error {
	_, err := s.DB.ExecContext(ctx, `DELETE FROM updates WHERE at < ?`, now.Add(-48*time.Hour).Unix())
	if err != nil {
		return err
	}
	_, err = s.DB.ExecContext(ctx, `DELETE FROM reminders WHERE sent = 1 AND fire_at < ?`, now.Add(-7*24*time.Hour).Unix())
	return err
}
