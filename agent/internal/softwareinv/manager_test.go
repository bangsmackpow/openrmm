package softwareinv

import (
	"context"
	"testing"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

func TestTestModeInventoryAndUninstall(t *testing.T) {
	t.Setenv("RMM_SOFTWARE_TEST", "1")
	manager := New(state.Identity{}, nil, nil)
	items := manager.testInventory()
	if len(items) != 2 {
		t.Fatalf("expected 2 fake inventory items, got %d", len(items))
	}
	if items[0].DisplayName != "OpenRMM Legacy Helper" && items[0].DisplayName != "OpenRMM Test App" {
		t.Fatalf("unexpected fake item: %+v", items[0])
	}

	target := items[0]
	outcome := manager.testUninstall(context.Background(), protocol.SoftwareUninstallMessage{
		Type:          "software_uninstall",
		OperationID:   "op_test",
		RegistryScope: target.RegistryScope,
		RegistryKey:   target.RegistryKey,
	})
	if outcome.Status != "succeeded" || !outcome.Removed {
		t.Fatalf("unexpected uninstall outcome: %+v", outcome)
	}
	remaining := manager.testInventory()
	if len(remaining) != 1 {
		t.Fatalf("expected 1 item after uninstall, got %d", len(remaining))
	}
	if remaining[0].RegistryScope == target.RegistryScope && remaining[0].RegistryKey == target.RegistryKey {
		t.Fatalf("uninstalled item still present: %+v", remaining[0])
	}

	// Uninstalling an already-absent entry is idempotent and reports removal.
	again := manager.testUninstall(context.Background(), protocol.SoftwareUninstallMessage{
		Type:          "software_uninstall",
		OperationID:   "op_test_2",
		RegistryScope: target.RegistryScope,
		RegistryKey:   target.RegistryKey,
	})
	if again.Status != "succeeded" || !again.Removed {
		t.Fatalf("expected idempotent success, got %+v", again)
	}
}
