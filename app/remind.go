package app

import "time"

const (
	prepLeadMin = 15 // «через 15 минут собираться / закругляться»
	allDayHour  = 10 // во сколько напоминать о деле «на весь день»
	morningHour = 9
	eveningHour = 19
)

// Повторные напоминания, пока человек не нажмёт кнопку: через 5, 10, 15 и 30 минут.
var nagDelays = []time.Duration{5 * time.Minute, 10 * time.Minute, 15 * time.Minute, 30 * time.Minute}

// IsMain — напоминание, на которое нужно ответить кнопкой (и которое повторяется).
func IsMain(kind string) bool { return kind == "start" || kind == "leave" || kind == "nag" }

// PlanReminders строит напоминания для ближайшего повтора записи.
func PlanReminders(it Item, loc *time.Location, now time.Time) []Reminder {
	if it.Start == nil || it.Status != "active" || it.Type == "idea" || it.Type == "shopping" {
		return nil
	}
	start := *it.Start
	occ := start.Unix()
	var rs []Reminder
	add := func(at time.Time, kind string) {
		if at.Before(now.Add(-time.Minute)) {
			return
		}
		rs = append(rs, Reminder{ItemID: it.ID, ChatID: it.ChatID, OccAt: occ, FireAt: at.Unix(), Kind: kind})
	}
	if it.AllDay {
		l := start.In(loc)
		add(time.Date(l.Year(), l.Month(), l.Day(), allDayHour, 0, 0, 0, loc), "start")
		return rs
	}
	travel := 0
	if it.TravelMin != nil {
		travel = *it.TravelMin
	}
	switch {
	case travel > 0:
		leave := start.Add(-time.Duration(travel) * time.Minute)
		add(leave.Add(-prepLeadMin*time.Minute), "prep")
		add(leave, "leave")
	case it.Type == "event":
		add(start.Add(-prepLeadMin*time.Minute), "prep")
		add(start, "start")
	default:
		add(start, "start")
	}
	return rs
}

// NextNag — следующее повторное напоминание, если ещё не все попытки исчерпаны.
func NextNag(r Reminder, now time.Time) (Reminder, bool) {
	if !IsMain(r.Kind) || r.Attempt >= len(nagDelays) {
		return Reminder{}, false
	}
	return Reminder{
		ItemID: r.ItemID, ChatID: r.ChatID, OccAt: r.OccAt,
		FireAt:  now.Add(nagDelays[r.Attempt]).Unix(),
		Kind:    "nag",
		Attempt: r.Attempt + 1,
	}, true
}

// NextOccurrence — следующий повтор после after (в часовом поясе пользователя).
func NextOccurrence(start time.Time, rec string, loc *time.Location, after time.Time) (time.Time, bool) {
	if rec != "daily" && rec != "weekly" && rec != "weekdays" {
		return time.Time{}, false
	}
	t := start.In(loc)
	for i := 0; i < 1000 && !t.After(after); i++ {
		switch rec {
		case "daily":
			t = t.AddDate(0, 0, 1)
		case "weekly":
			t = t.AddDate(0, 0, 7)
		case "weekdays":
			t = t.AddDate(0, 0, 1)
			for t.Weekday() == time.Saturday || t.Weekday() == time.Sunday {
				t = t.AddDate(0, 0, 1)
			}
		}
	}
	return t, true
}

// FixPast переносит время, которое модель поставила в прошлое (например «в 9 таблетки» в 14:00),
// на ближайшее будущее. Возвращает true, если пришлось переносить.
func FixPast(start time.Time, allDay bool, rec string, loc *time.Location, now time.Time) (time.Time, bool) {
	if allDay {
		l := now.In(loc)
		today := time.Date(l.Year(), l.Month(), l.Day(), 0, 0, 0, 0, loc)
		if !start.Before(today) {
			return start, false
		}
	} else if !start.Before(now.Add(-time.Minute)) {
		return start, false
	}
	if next, ok := NextOccurrence(start, rec, loc, now); ok {
		return next, true
	}
	// Не повторяющееся: двигаем на сутки вперёд, только если промах меньше суток.
	if now.Sub(start) < 24*time.Hour {
		return start.AddDate(0, 0, 1), true
	}
	return start, false
}

// SnoozeEvening — «вечером»: сегодня в 19:00, а если уже вечер — завтра в 9:00.
func SnoozeEvening(now time.Time, loc *time.Location) time.Time {
	l := now.In(loc)
	ev := time.Date(l.Year(), l.Month(), l.Day(), eveningHour, 0, 0, 0, loc)
	if l.Before(ev.Add(-30 * time.Minute)) {
		return ev
	}
	return time.Date(l.Year(), l.Month(), l.Day()+1, morningHour, 0, 0, 0, loc)
}
