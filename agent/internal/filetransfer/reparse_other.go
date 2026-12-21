//go:build !windows

package filetransfer

func isReparsePoint(string) bool {
	return false
}
