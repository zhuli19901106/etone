package api

import (
	"strings"
	"testing"
)

func TestAnnotateMentions(t *testing.T) {
	roster := []mentionPerson{
		{ID: "u-admin", Name: "super admin", ascii: true},
		{ID: "u-liuyang", Name: "刘洋", ascii: false},
	}
	cases := []struct {
		name string
		in   string
		want []string
		not  []string
	}{
		{
			name: "plain names and existing at symbol",
			in:   "- @super admin 指派刘洋明天升级系统；刘洋又要求 super admin 发版。",
			want: []string{
				"[@super admin](etone://user/u-admin)",
				"[@刘洋](etone://user/u-liuyang)",
				"[@刘洋](etone://user/u-liuyang)又要求 [@super admin](etone://user/u-admin)",
			},
			not: []string{"@[@刘洋]", "superadmin"},
		},
		{
			name: "existing links and inline code are protected",
			in:   "- 已有 [@刘洋](etone://user/u-liuyang) 和 `@刘洋` 以及 [文档](https://a.b)",
			want: []string{"[@刘洋](etone://user/u-liuyang)", "`@刘洋`", "[文档](https://a.b)"},
			not:  []string{"[@[@刘洋]"},
		},
		{
			name: "ascii name boundaries prevent partial word matches",
			in:   "superadmin 不是 super admin",
			want: []string{"superadmin 不是 [@super admin](etone://user/u-admin)"},
			not:  []string{"[@super admin](etone://user/u-admin)admin"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := annotateMentions(tc.in, roster)
			for _, w := range tc.want {
				if !strings.Contains(got, w) {
					t.Fatalf("annotateMentions(%q) missing %q; got %q", tc.in, w, got)
				}
			}
			for _, n := range tc.not {
				if strings.Contains(got, n) {
					t.Fatalf("annotateMentions(%q) unexpectedly contains %q; got %q", tc.in, n, got)
				}
			}
		})
	}
}
