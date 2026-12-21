//go:build windows

package filetransfer

import "golang.org/x/sys/windows"

func isReparsePoint(path string) bool {
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return true
	}
	attrs, err := windows.GetFileAttributes(pathPtr)
	if err != nil {
		return false
	}
	return attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
