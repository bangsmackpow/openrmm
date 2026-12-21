package software

import (
	"reflect"
	"testing"
)

func TestParseCommandLineArgs(t *testing.T) {
	cases := []struct {
		input string
		want  []string
	}{
		{"", nil},
		{"/S", []string{"/S"}},
		{"/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-", []string{"/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"}},
		{`/quiet /norestart ALLUSERS=1 INSTALLDIR="C:\Program Files\App"`, []string{"/quiet", "/norestart", "ALLUSERS=1", `INSTALLDIR=C:\Program Files\App`}},
		{`/s /v"/qn"`, []string{"/s", "/v/qn"}},
		{`/D=C:\Program Files\My App`, []string{`/D=C:\Program`, `Files\My`, `App`}},
		{`/log "C:\Temp\my log.txt"`, []string{"/log", `C:\Temp\my log.txt`}},
		{`/path "C:\with space\"quoted\""`, []string{"/path", `C:\with space"quoted"`}},
	}
	for _, tc := range cases {
		got := ParseCommandLineArgs(tc.input)
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("ParseCommandLineArgs(%q) = %#v, want %#v", tc.input, got, tc.want)
		}
	}
}
