package executor

import "testing"

func TestANSIStripperRemovesCSIAndOSC(t *testing.T) {
	stripper := &ansiStripper{}
	input := []byte("\x1b[32;1mHotFixID\x1b[0m Description\nKB123\x1b]0;title\x07 done\n")
	got := string(stripper.strip(input))
	want := "HotFixID Description\nKB123 done\n"
	if got != want {
		t.Fatalf("strip = %q, want %q", got, want)
	}
}

func TestANSIStripperHandlesSequencesSplitAcrossChunks(t *testing.T) {
	stripper := &ansiStripper{}
	var got []byte
	got = append(got, stripper.strip([]byte("Header \x1b"))...)
	got = append(got, stripper.strip([]byte("[32;1mcol\x1b["))...)
	got = append(got, stripper.strip([]byte("0m value"))...)
	if string(got) != "Header col value" {
		t.Fatalf("strip across chunks = %q", string(got))
	}
	if string(stripper.strip([]byte("!"))) != "!" {
		t.Fatal("stripper should pass normal text through")
	}
}
