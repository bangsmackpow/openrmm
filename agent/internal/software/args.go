package software

import "strings"

// ParseCommandLineArgs splits a Windows-style argument string into argv
// entries. Whitespace separates arguments, single or double quotes group
// text (including quotes embedded inside a token such as /v"/qn"), and a
// backslash escapes the following quote inside quotes while ordinary Windows
// path separators are preserved.
func ParseCommandLineArgs(input string) []string {
	var args []string
	var current strings.Builder
	inToken := false
	var quote rune
	runes := []rune(strings.TrimSpace(input))
	for i := 0; i < len(runes); i++ {
		ch := runes[i]
		if quote != 0 {
			if ch == '\\' && i+1 < len(runes) && runes[i+1] == quote {
				current.WriteRune(quote)
				i++
				continue
			}
			if ch == quote {
				quote = 0
				continue
			}
			current.WriteRune(ch)
			continue
		}
		if ch == '\\' && i+1 < len(runes) && (runes[i+1] == '"' || runes[i+1] == '\'') {
			current.WriteRune(runes[i+1])
			inToken = true
			i++
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			inToken = true
			continue
		}
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			if inToken {
				args = append(args, current.String())
				current.Reset()
				inToken = false
			}
			continue
		}
		current.WriteRune(ch)
		inToken = true
	}
	if inToken {
		args = append(args, current.String())
	}
	return args
}
