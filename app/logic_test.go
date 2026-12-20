package app

import (
	"strings"
	"testing"
	"time"
)

var msk = time.FixedZone("", 180*60)

// 2026-12-20 — воскресенье, 14:00 по Москве.
var now = time.Date(2026, 12, 20, 14, 0, 0, 0, msk)

func ip(v int) *int         { return &v }
func sp(v string) *string   { return &v }
func at(s string) time.Time { t, _ := time.ParseInLocation("2006-01-02 15:04", s, msk); return t }

func TestParseActionsTolerant(t *testing.T) {
	cases := map[string]int{
		`{"actions":[{"op":"create","title":"A"},{"op":"delete","id":2}]}`:  2,
		"```json\n{\"actions\":[{\"op\":\"create\",\"title\":\"A\"}]}\n```": 1,
		`[{"type":"task","title":"A"}]`:                                     1,
		`{"items":[{"type":"task","title":"A"}]}`:                           1,
		"\n\n Вот: {\"actions\":[{\"op\":\"reply\",\"text\":\"hi\"}]}":      1,
	}
	for in, want := range cases {
		acts, err := ParseActions(in)
		if err != nil || len(acts) != want {
			t.Errorf("ParseActions(%q) = %d, %v; want %d", in, len(acts), err, want)
		}
		if err == nil && acts[0].Op == "" {
			t.Errorf("empty op for %q", in)
		}
	}
	if _, err := ParseActions(`{"actions":[]}`); err == nil {
		t.Error("empty actions should fail validation (so we retry with fallback model)")
	}
	if _, err := ParseActions(`не json`); err == nil {
		t.Error("garbage should fail")
	}
}

func TestParseLocal(t *testing.T) {
	got, dateOnly, err := ParseLocal("2026-12-25T11:00|null", msk)
	if err != nil || dateOnly || !got.Equal(at("2026-12-25 11:00")) {
		t.Errorf("|null suffix: %v %v %v", got, dateOnly, err)
	}
	got, _, _ = ParseLocal("2026-12-25T11:00:00+03:00", msk)
	if !got.Equal(at("2026-12-25 11:00")) {
		t.Errorf("RFC3339: %v", got)
	}
	got, dateOnly, _ = ParseLocal("2026-12-23", msk)
	if !dateOnly || !got.Equal(at("2026-12-23 00:00")) {
		t.Errorf("date only: %v %v", got, dateOnly)
	}
	if _, _, err := ParseLocal("null", msk); err == nil {
		t.Error("null must fail")
	}
}

func TestPromptCalendarWeekdays(t *testing.T) {
	p := BuildPrompt(now.UTC(), 180, nil)
	for _, want := range []string{"2026-12-20 14:00 (воскресенье)", "2026-12-21 — пн (завтра)", "2026-12-25 — пт", "2026-12-26 — сб", "UTC+3"} {
		if !strings.Contains(p, want) {
			t.Errorf("prompt lacks %q", want)
		}
	}
}

func TestPlanRemindersTravel(t *testing.T) {
	s := at("2026-12-21 15:00").UTC()
	it := Item{ID: 1, ChatID: 9, Type: "event", Title: "Зубной", Start: &s, TravelMin: ip(40), Status: "active"}
	rs := PlanReminders(it, msk, now)
	if len(rs) != 2 {
		t.Fatalf("got %d reminders", len(rs))
	}
	if rs[0].Kind != "prep" || rs[0].FireAt != at("2026-12-21 14:05").Unix() {
		t.Errorf("prep at %v", time.Unix(rs[0].FireAt, 0).In(msk))
	}
	if rs[1].Kind != "leave" || rs[1].FireAt != at("2026-12-21 14:20").Unix() {
		t.Errorf("leave at %v", time.Unix(rs[1].FireAt, 0).In(msk))
	}
}

func TestPlanRemindersKinds(t *testing.T) {
	s := at("2026-12-20 16:00").UTC()
	task := Item{Type: "task", Start: &s, Status: "active"}
	if rs := PlanReminders(task, msk, now); len(rs) != 1 || rs[0].Kind != "start" {
		t.Errorf("task: %+v", rs)
	}
	ev := Item{Type: "event", Start: &s, Status: "active"}
	if rs := PlanReminders(ev, msk, now); len(rs) != 2 || rs[0].Kind != "prep" {
		t.Errorf("event: %+v", rs)
	}
	d := at("2026-12-23 00:00").UTC()
	allDay := Item{Type: "task", Start: &d, AllDay: true, Status: "active"}
	if rs := PlanReminders(allDay, msk, now); len(rs) != 1 || rs[0].FireAt != at("2026-12-23 10:00").Unix() {
		t.Errorf("all day: %+v", rs)
	}
	idea := Item{Type: "idea", Start: &s, Status: "active"}
	if rs := PlanReminders(idea, msk, now); len(rs) != 0 {
		t.Errorf("idea must have no reminders")
	}
	// Подготовка уже в прошлом — её пропускаем, основное оставляем.
	soon := at("2026-12-20 14:05").UTC()
	ev2 := Item{Type: "event", Start: &soon, Status: "active"}
	if rs := PlanReminders(ev2, msk, now); len(rs) != 1 || rs[0].Kind != "start" {
		t.Errorf("past prep: %+v", rs)
	}
}

func TestNagSequence(t *testing.T) {
	r := Reminder{Kind: "start"}
	var count int
	for {
		n, ok := NextNag(r, now)
		if !ok {
			break
		}
		count++
		r = n
	}
	if count != len(nagDelays) {
		t.Errorf("nags = %d", count)
	}
	if _, ok := NextNag(Reminder{Kind: "prep"}, now); ok {
		t.Error("prep must not nag")
	}
}

func TestNextOccurrence(t *testing.T) {
	fri := at("2026-12-25 09:00")
	got, _ := NextOccurrence(fri, "weekdays", msk, fri)
	if !got.Equal(at("2026-12-28 09:00")) {
		t.Errorf("weekdays after Friday = %v", got)
	}
	got, _ = NextOccurrence(at("2026-12-20 09:00"), "daily", msk, now)
	if !got.Equal(at("2026-12-21 09:00")) {
		t.Errorf("daily = %v", got)
	}
	if _, ok := NextOccurrence(fri, "", msk, now); ok {
		t.Error("no recurrence")
	}
}

func TestFixPast(t *testing.T) {
	// «каждый день в 9 таблетки», сказано в 14:00 → завтра 9:00
	got, shifted := FixPast(at("2026-12-20 09:00"), false, "daily", msk, now)
	if !shifted || !got.Equal(at("2026-12-21 09:00")) {
		t.Errorf("daily past: %v %v", got, shifted)
	}
	got, shifted = FixPast(at("2026-12-20 09:00"), false, "", msk, now)
	if !shifted || !got.Equal(at("2026-12-21 09:00")) {
		t.Errorf("one-off past: %v %v", got, shifted)
	}
	got, shifted = FixPast(at("2026-12-20 00:00"), true, "", msk, now)
	if shifted {
		t.Errorf("all-day today must stay: %v", got)
	}
	if _, shifted = FixPast(at("2026-12-21 09:00"), false, "", msk, now); shifted {
		t.Error("future must stay")
	}
}

func TestBuildItem(t *testing.T) {
	a := Action{Op: "create", Type: "event", Title: sp("Зубной"), Start: sp("2026-12-21T15:00"), TravelMin: ip(40), DurationMin: ip(0)}
	it, shifted, ok := buildItem(a, 9, "", msk, now)
	if !ok || shifted || it.Start == nil || it.DurationMin != nil || *it.TravelMin != 40 {
		t.Errorf("buildItem: %+v", it)
	}
	shop := Action{Op: "create", Type: "shopping", Title: sp("Молоко"), Start: sp("2026-12-20T14:00")}
	it, _, _ = buildItem(shop, 9, "", msk, now)
	if it.Start != nil {
		t.Error("shopping must not get a time")
	}
	weird := Action{Op: "create", Type: "meeting", Start: sp("2026-12-23T00:00"), AllDay: func() *bool { b := true; return &b }()}
	it, _, _ = buildItem(weird, 9, "сдать отчёт в среду", msk, now)
	if it.Type != "task" || it.Title == "" || !it.AllDay {
		t.Errorf("fallbacks: %+v", it)
	}
}

func TestParseTZ(t *testing.T) {
	cases := map[string]int{"+3": 180, "3": 180, "UTC+5": 300, "-4": -240, "+5:30": 330}
	for in, want := range cases {
		if got, ok := parseTZ(in); !ok || got != want {
			t.Errorf("parseTZ(%q) = %d %v", in, got, ok)
		}
	}
	if _, ok := parseTZ("мск"); ok {
		t.Error("text must fail")
	}
}

func TestSnoozeEvening(t *testing.T) {
	if got := SnoozeEvening(now, msk); !got.Equal(at("2026-12-20 19:00")) {
		t.Errorf("afternoon → %v", got)
	}
	if got := SnoozeEvening(at("2026-12-20 20:00"), msk); !got.Equal(at("2026-12-21 09:00")) {
		t.Errorf("evening → %v", got)
	}
}
