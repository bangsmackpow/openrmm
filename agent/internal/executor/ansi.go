package executor

// StreamCleaner strips ANSI/VT escape sequences from streamed chunks while
// preserving sequences split across chunk boundaries. It is not safe for
// concurrent use; give each output stream its own cleaner.
type StreamCleaner struct {
	stripper ansiStripper
}

func (c *StreamCleaner) Strip(input []byte) []byte {
	return c.stripper.strip(input)
}

// ansiStripper removes ANSI/VT escape sequences from streamed command output
// (PowerShell 7 table headers, coloured Write-Host output, progress spinners,
// etc.) while handling sequences split across read chunks.
type ansiStripper struct {
	pending []byte
}

func (s *ansiStripper) strip(input []byte) []byte {
	if len(input) == 0 {
		return nil
	}
	var data []byte
	if len(s.pending) > 0 {
		data = make([]byte, 0, len(s.pending)+len(input))
		data = append(data, s.pending...)
		data = append(data, input...)
		s.pending = nil
	} else {
		data = input
	}

	out := make([]byte, 0, len(data))
	for index := 0; index < len(data); {
		if data[index] != 0x1b {
			out = append(out, data[index])
			index++
			continue
		}
		if index+1 >= len(data) {
			s.pending = append([]byte(nil), data[index:]...)
			break
		}
		switch data[index+1] {
		case '[': // CSI: ESC [ params intermediates final
			cursor := index + 2
			complete := false
			for cursor < len(data) {
				code := data[cursor]
				cursor++
				if code >= 0x40 && code <= 0x7e {
					complete = true
					break
				}
			}
			if !complete {
				s.pending = append([]byte(nil), data[index:]...)
				return out
			}
			index = cursor
		case ']': // OSC: ESC ] ... BEL or ST (ESC \)
			cursor := index + 2
			found := false
			for cursor < len(data) {
				if data[cursor] == 0x07 {
					cursor++
					found = true
					break
				}
				if data[cursor] == 0x1b && cursor+1 < len(data) && data[cursor+1] == '\\' {
					cursor += 2
					found = true
					break
				}
				cursor++
			}
			if !found {
				s.pending = append([]byte(nil), data[index:]...)
				return out
			}
			index = cursor
		default:
			// Two-byte escape sequence.
			index += 2
		}
	}
	return out
}
