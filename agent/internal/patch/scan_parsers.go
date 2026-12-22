package patch

import (
	"strconv"
	"strings"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

// parseOSRelease extracts a display caption and version id from /etc/os-release.
func parseOSRelease(text string) (caption string, version string) {
	values := make(map[string]string)
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
			value = value[1 : len(value)-1]
		}
		values[strings.TrimSpace(key)] = value
	}
	caption = values["PRETTY_NAME"]
	if caption == "" {
		caption = strings.TrimSpace(values["NAME"] + " " + values["VERSION"])
	}
	if caption == "" {
		caption = "Linux"
	}
	version = values["VERSION_ID"]
	if version == "" {
		version = values["VERSION"]
	}
	if len(caption) > 200 {
		caption = caption[:200]
	}
	if len(version) > 64 {
		version = version[:64]
	}
	return caption, version
}

func clip(value string, limit int) string {
	value = strings.TrimSpace(value)
	if len(value) > limit {
		return value[:limit]
	}
	return value
}

func errorDetail(err error, detail string) string {
	detail = strings.TrimSpace(detail)
	if detail != "" {
		return detail
	}
	if err == nil {
		return ""
	}
	return err.Error()
}

func linuxUpdateID(manager, name, version string) string {
	return clip(manager+":"+name+":"+version, 128)
}

func linuxCategories(manager, suite string) ([]string, string) {
	categories := []string{"OS Updates", manager}
	severity := ""
	if strings.Contains(strings.ToLower(suite), "security") {
		categories = append(categories, "Security Updates")
		severity = "Important"
	}
	return categories, severity
}

// parseAptUpgradable parses `apt list --upgradable` output into read-only patch entries.
func parseAptUpgradable(output string) []protocol.PatchUpdate {
	updates := make([]protocol.PatchUpdate, 0)
	seen := make(map[string]bool)
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "Listing") || strings.HasPrefix(line, "WARNING") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		pkg, suite, ok := strings.Cut(fields[0], "/")
		if !ok || pkg == "" || suite == "" {
			continue
		}
		version := strings.TrimSpace(fields[1])
		if version == "" {
			continue
		}
		id := linuxUpdateID("apt", pkg, version)
		if seen[id] {
			continue
		}
		seen[id] = true
		categories, severity := linuxCategories("apt", suite)
		title := clip(pkg+" "+version, 500)
		if len(fields) >= 3 {
			title = clip(title+" ("+fields[2]+")", 500)
		}
		updates = append(updates, protocol.PatchUpdate{
			UpdateID:   id,
			KBIDs:      []string{},
			Title:      title,
			Categories: categories,
			Severity:   severity,
		})
	}
	return updates
}

// parseDnfCheckUpdate parses `dnf -q check-update` output into read-only patch entries.
func parseDnfCheckUpdate(output string) []protocol.PatchUpdate {
	updates := make([]protocol.PatchUpdate, 0)
	seen := make(map[string]bool)
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasSuffix(line, ":") {
			continue
		}
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "last metadata") || strings.HasPrefix(lower, "obsoleting") ||
			strings.HasPrefix(lower, "security:") || strings.HasPrefix(lower, "updating") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		nameArch := fields[0]
		if !strings.Contains(nameArch, ".") {
			continue
		}
		version := fields[1]
		repo := fields[2]
		id := linuxUpdateID("dnf", nameArch, version)
		if seen[id] {
			continue
		}
		seen[id] = true
		categories, severity := linuxCategories("dnf", repo)
		updates = append(updates, protocol.PatchUpdate{
			UpdateID:   id,
			KBIDs:      []string{},
			Title:      clip(nameArch+" "+version+" ("+repo+")", 500),
			Categories: categories,
			Severity:   severity,
		})
	}
	return updates
}

// parseSoftwareUpdateList parses `softwareupdate --list` output (macOS).
func parseSoftwareUpdateList(output string) []protocol.PatchUpdate {
	type pending struct {
		label   string
		title   string
		version string
		size    int64
		action  string
	}
	items := make([]pending, 0)
	var current *pending
	flush := func() {
		if current == nil || strings.TrimSpace(current.label) == "" {
			return
		}
		items = append(items, *current)
		current = nil
	}
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "* Label:") {
			flush()
			current = &pending{label: strings.TrimSpace(strings.TrimPrefix(line, "* Label:"))}
			continue
		}
		if current == nil {
			continue
		}
		if strings.HasPrefix(line, "Title:") {
			parts := strings.Split(line, ",")
			for _, part := range parts {
				piece := strings.TrimSpace(part)
				if strings.HasPrefix(piece, "Title:") {
					current.title = strings.TrimSpace(strings.TrimPrefix(piece, "Title:"))
				} else if strings.HasPrefix(piece, "Version:") {
					current.version = strings.TrimSpace(strings.TrimPrefix(piece, "Version:"))
				} else if strings.HasPrefix(piece, "Size:") {
					sizeText := strings.TrimSpace(strings.TrimPrefix(piece, "Size:"))
					sizeText = strings.TrimSuffix(sizeText, "KiB")
					sizeText = strings.TrimSuffix(sizeText, "KB")
					if parsed, err := strconv.ParseInt(strings.TrimSpace(sizeText), 10, 64); err == nil && parsed > 0 {
						current.size = parsed * 1024
					}
				} else if strings.HasPrefix(piece, "Action:") {
					current.action = strings.TrimSpace(strings.TrimPrefix(piece, "Action:"))
				}
			}
		}
	}
	flush()

	updates := make([]protocol.PatchUpdate, 0, len(items))
	seen := make(map[string]bool)
	for _, item := range items {
		if seen[item.label] {
			continue
		}
		seen[item.label] = true
		title := item.title
		if title == "" {
			title = item.label
		}
		if item.version != "" && !strings.Contains(title, item.version) {
			title = title + " " + item.version
		}
		categories := []string{"OS Updates", "macOS"}
		severity := ""
		if strings.Contains(strings.ToLower(title), "security") {
			categories = append(categories, "Security Updates")
			severity = "Important"
		}
		rebootBehavior := ""
		if strings.Contains(strings.ToLower(item.action), "restart") {
			rebootBehavior = "CanRequestReboot"
		}
		updates = append(updates, protocol.PatchUpdate{
			UpdateID:       clip("darwin:"+item.label, 128),
			KBIDs:          []string{},
			Title:          clip(title, 500),
			Categories:     categories,
			Severity:       severity,
			SizeBytes:      item.size,
			RebootBehavior: rebootBehavior,
		})
	}
	return updates
}
