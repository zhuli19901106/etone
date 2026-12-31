package api

import (
	"testing"
	"time"
)

func TestResolveMeetingTodoTimes(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)
	meeting := time.Date(2026, 12, 31, 15, 0, 0, 0, loc) // Thursday
	cases := []struct {
		name       string
		dueText    string
		timeStart  string
		timeEnd    string
		wantNil    bool
		wantDate   string
		wantAllDay bool
		wantStart  string
		wantEnd    string
	}{
		{name: "tomorrow all day", dueText: "明天", wantDate: "2027-01-01", wantAllDay: true, wantStart: "2027-01-01T00:00:00+08:00", wantEnd: "2027-01-01T23:59:59+08:00"},
		{name: "day after tomorrow timed", dueText: "后天", timeStart: "14:30", timeEnd: "15:00", wantDate: "2027-01-02", wantStart: "2027-01-02T14:30:00+08:00", wantEnd: "2027-01-02T15:00:00+08:00"},
		{name: "friday", dueText: "周五前", wantDate: "2027-01-01", wantAllDay: true, wantStart: "2027-01-01T00:00:00+08:00", wantEnd: "2027-01-01T23:59:59+08:00"},
		{name: "next monday", dueText: "下周一", wantDate: "2027-01-04", wantAllDay: true, wantStart: "2027-01-04T00:00:00+08:00", wantEnd: "2027-01-04T23:59:59+08:00"},
		{name: "explicit month day next year", dueText: "1月2日", wantDate: "2027-01-02", wantAllDay: true, wantStart: "2027-01-02T00:00:00+08:00", wantEnd: "2027-01-02T23:59:59+08:00"},
		{name: "clock range inside due text", dueText: "10:30-11:00", timeStart: "", timeEnd: "", wantNil: true},
		{name: "fuzzy no date", dueText: "待确认", wantNil: true},
		{name: "rapid no date", dueText: "尽快", wantNil: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			start, end, allDay := resolveMeetingTodoTimes(meeting, tc.dueText, tc.timeStart, tc.timeEnd)
			if tc.wantNil {
				if start != nil || end != nil {
					t.Fatalf("expected no date, got %v %v", start, end)
				}
				return
			}
			if start == nil || end == nil {
				t.Fatalf("expected dates, got nil")
			}
			if allDay != tc.wantAllDay {
				t.Fatalf("allDay=%v want %v", allDay, tc.wantAllDay)
			}
			if start.Format(time.RFC3339) != tc.wantStart || end.Format(time.RFC3339) != tc.wantEnd {
				t.Fatalf("got %s .. %s, want %s .. %s", start.Format(time.RFC3339), end.Format(time.RFC3339), tc.wantStart, tc.wantEnd)
			}
			if start.Format("2006-01-02") != tc.wantDate {
				t.Fatalf("date=%s want %s", start.Format("2006-01-02"), tc.wantDate)
			}
		})
	}
}

func TestResolveMeetingTodoTimesClockRangeInDueText(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)
	meeting := time.Date(2026, 12, 31, 15, 0, 0, 0, loc)
	start, end, allDay := resolveMeetingTodoTimes(meeting, "明天 10:30-11:00", "", "")
	if allDay || start == nil || end == nil {
		t.Fatalf("expected timed dates, got allDay=%v start=%v end=%v", allDay, start, end)
	}
	if start.Format(time.RFC3339) != "2027-01-01T10:30:00+08:00" || end.Format(time.RFC3339) != "2027-01-01T11:00:00+08:00" {
		t.Fatalf("got %s .. %s", start.Format(time.RFC3339), end.Format(time.RFC3339))
	}
}
