package api

import (
	"strings"
	"testing"
)

func TestFormatTranscriptWindowKeepsHeadAndTail(t *testing.T) {
	segs := []MeetingSegment{
		{SpeakerName: "super admin", Text: "第一条：明天我去客户那边做技术讲座。"},
		{SpeakerName: "super admin", Text: "第二条：刘洋后天去客户那边更新系统并做平台升级。"},
		{SpeakerName: "刘洋", Text: "第三条：平台很久没更新了，测试、代码合入和发版要推进一下。"},
		{SpeakerName: "super admin", Text: "第四条：没问题，我和团队联系推进这项工作。"},
	}
	all := formatTranscriptWindow(segs, 500, true)
	for _, want := range []string{"技术讲座", "平台升级", "发版", "推进这项工作"} {
		if !strings.Contains(all, want) {
			t.Fatalf("full transcript missing %q: %s", want, all)
		}
	}
	windowed := formatTranscriptWindow(segs, 92, true)
	if !strings.Contains(windowed, "中间部分发言略") {
		t.Fatalf("expected middle omission marker: %s", windowed)
	}
	if !strings.Contains(windowed, "技术讲座") || !strings.Contains(windowed, "推进这项工作") {
		t.Fatalf("expected head and tail to be preserved: %s", windowed)
	}
}
