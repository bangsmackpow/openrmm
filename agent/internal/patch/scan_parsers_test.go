package patch

import "testing"

func TestParseOSRelease(t *testing.T) {
	caption, version := parseOSRelease(`NAME="Ubuntu"
VERSION="24.04.1 LTS (Noble Numbat)"
VERSION_ID="24.04"
PRETTY_NAME="Ubuntu 24.04.1 LTS"
`)
	if caption != "Ubuntu 24.04.1 LTS" || version != "24.04" {
		t.Fatalf("parseOSRelease = %q %q", caption, version)
	}
	caption, version = parseOSRelease("NAME=\"Rocky Linux\"\nVERSION=\"9.4 (Blue Onyx)\"\n")
	if caption != "Rocky Linux 9.4 (Blue Onyx)" {
		t.Fatalf("fallback caption = %q", caption)
	}
	if version != "9.4 (Blue Onyx)" {
		t.Fatalf("fallback version = %q", version)
	}
}

func TestParseAptUpgradable(t *testing.T) {
	output := `Listing...
libssl3/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]
curl/noble-updates 8.5.0-2ubuntu10.6 amd64 [upgradable from: 8.5.0-2ubuntu10.5]
`
	updates := parseAptUpgradable(output)
	if len(updates) != 2 {
		t.Fatalf("expected 2 apt updates, got %d: %+v", len(updates), updates)
	}
	if updates[0].UpdateID != "apt:libssl3:3.0.13-0ubuntu3.5" || updates[0].Severity != "Important" {
		t.Fatalf("unexpected security update: %+v", updates[0])
	}
	if len(updates[0].Categories) != 3 || updates[0].Categories[2] != "Security Updates" {
		t.Fatalf("unexpected categories: %+v", updates[0].Categories)
	}
	if updates[1].Severity != "" || updates[1].Categories[0] != "OS Updates" {
		t.Fatalf("unexpected regular update: %+v", updates[1])
	}
}

func TestParseDnfCheckUpdate(t *testing.T) {
	output := `Last metadata expiration check: 0:10:00 ago on Mon 01 Jan 2026.
openssl-libs.x86_64                        1:3.0.7-28.el9_4               baseos
kernel.x86_64                              5.14.0-427.28.1.el9_4         baseos
openssl.x86_64                             1:3.0.7-28.el9_4               baseos-security

Obsoleting Packages
`
	updates := parseDnfCheckUpdate(output)
	if len(updates) != 3 {
		t.Fatalf("expected 3 dnf updates, got %d: %+v", len(updates), updates)
	}
	if updates[2].Severity != "Important" || updates[2].UpdateID != "dnf:openssl.x86_64:1:3.0.7-28.el9_4" {
		t.Fatalf("unexpected dnf security update: %+v", updates[2])
	}
	if updates[1].Title != "kernel.x86_64 5.14.0-427.28.1.el9_4 (baseos)" {
		t.Fatalf("unexpected dnf title: %q", updates[1].Title)
	}
}

func TestParseSoftwareUpdateList(t *testing.T) {
	output := `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: macOS Sequoia 15.6.1-24G90
	Title: macOS Sequoia 15.6.1, Version: 15.6.1, Size: 123456KiB, Recommended: YES, Action: restart,
* Label: Security Update 2026-001
	Title: Security Update 2026-001, Version: 1.0, Size: 1024KiB, Recommended: YES,
`
	updates := parseSoftwareUpdateList(output)
	if len(updates) != 2 {
		t.Fatalf("expected 2 macOS updates, got %d: %+v", len(updates), updates)
	}
	if updates[0].UpdateID != "darwin:macOS Sequoia 15.6.1-24G90" || updates[0].SizeBytes != 123456*1024 || updates[0].RebootBehavior != "CanRequestReboot" {
		t.Fatalf("unexpected macOS update: %+v", updates[0])
	}
	if updates[1].Severity != "Important" {
		t.Fatalf("expected security severity: %+v", updates[1])
	}
}
