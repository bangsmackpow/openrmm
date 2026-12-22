package telemetry

import (
	"encoding/binary"
	"testing"
)

func TestParseProcStatCPU(t *testing.T) {
	idle, total, ok := parseProcStatCPU("cpu  100 20 30 850 40 5 5 0 0 0")
	if !ok {
		t.Fatal("expected /proc/stat cpu line to parse")
	}
	if total != 1050 || idle != 890 {
		t.Fatalf("idle=%d total=%d, want idle=890 total=1050", idle, total)
	}
	if _, _, ok := parseProcStatCPU("cpu0 1 2 3 4"); ok {
		t.Fatal("per-core line should not be accepted as aggregate cpu")
	}
	if _, _, ok := parseProcStatCPU("cpu 1 2 x 4 5"); ok {
		t.Fatal("non-numeric line should fail")
	}
}

func TestParseProcMeminfo(t *testing.T) {
	text := "MemTotal:       16384000 kB\nMemFree:         1000000 kB\nMemAvailable:    8192000 kB\nBuffers:          100000 kB\nCached:          3000000 kB\n"
	total, available, err := parseProcMeminfo(text)
	if err != nil {
		t.Fatalf("parseProcMeminfo: %v", err)
	}
	if total != 16384000*1024 || available != 8192000*1024 {
		t.Fatalf("total=%d available=%d", total, available)
	}
	fallback := "MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 350 kB\n"
	total, available, err = parseProcMeminfo(fallback)
	if err != nil {
		t.Fatalf("fallback parse: %v", err)
	}
	if total != 1000*1024 || available != 500*1024 {
		t.Fatalf("fallback total=%d available=%d", total, available)
	}
	if _, _, err := parseProcMeminfo("MemFree: 10 kB\n"); err == nil {
		t.Fatal("expected missing MemTotal error")
	}
}

func TestParseProcMounts(t *testing.T) {
	text := `proc /proc proc rw 0 0
sysfs /sys sysfs rw 0 0
/dev/sda2 / ext4 rw,relatime 0 0
/dev/sda1 /boot/efi vfat rw 0 0
/dev/sdb1 /mnt/My\040Drive xfs rw 0 0
/dev/loop0 /snap/core/1 squashfs ro 0 0
overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0
tmpfs /run tmpfs rw 0 0
`
	entries := parseProcMounts(text)
	if len(entries) != 3 {
		t.Fatalf("expected 3 real mounts, got %d: %+v", len(entries), entries)
	}
	if entries[0].Mount != "/" || entries[0].FSType != "ext4" {
		t.Fatalf("unexpected root entry: %+v", entries[0])
	}
	if entries[1].Mount != "/mnt/My Drive" || entries[1].FSType != "xfs" {
		t.Fatalf("unexpected escaped mount entry: %+v", entries[1])
	}
	if entries[2].FSType != "overlay" {
		t.Fatalf("unexpected overlay entry: %+v", entries[2])
	}
}

func TestParseDarwinVMStat(t *testing.T) {
	text := `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               1000.
Pages active:                             2000.
Pages inactive:                           3000.
Pages speculative:                         500.
Pages throttled:                             0.
Pages wired down:                         1000.
`
	pageSize, free, inactive, speculative, err := parseDarwinVMStat(text)
	if err != nil {
		t.Fatalf("parseDarwinVMStat: %v", err)
	}
	if pageSize != 16384 || free != 1000 || inactive != 3000 || speculative != 500 {
		t.Fatalf("unexpected vm_stat parse: pageSize=%d free=%d inactive=%d speculative=%d", pageSize, free, inactive, speculative)
	}
	if _, _, _, _, err := parseDarwinVMStat("garbage"); err == nil {
		t.Fatal("expected vm_stat parse error")
	}
}

func TestParseCPTime(t *testing.T) {
	idle, total, err := parseCPTimeFields("10 20 30 40 900")
	if err != nil || idle != 900 || total != 1000 {
		t.Fatalf("fields parse: idle=%d total=%d err=%v", idle, total, err)
	}
	raw64 := make([]byte, 40)
	for i, value := range []uint64{10, 20, 30, 40, 900} {
		binary.LittleEndian.PutUint64(raw64[i*8:i*8+8], value)
	}
	idle, total, err = parseCPTimeBytes(raw64)
	if err != nil || idle != 900 || total != 1000 {
		t.Fatalf("uint64 raw parse: idle=%d total=%d err=%v", idle, total, err)
	}
	raw32 := make([]byte, 20)
	for i, value := range []uint32{10, 20, 30, 40, 900} {
		binary.LittleEndian.PutUint32(raw32[i*4:i*4+4], value)
	}
	idle, total, err = parseCPTimeBytes(raw32)
	if err != nil || idle != 900 || total != 1000 {
		t.Fatalf("uint32 raw parse: idle=%d total=%d err=%v", idle, total, err)
	}
	if _, _, err := parseCPTimeBytes([]byte{1, 2, 3}); err == nil {
		t.Fatal("expected invalid raw length error")
	}
}
