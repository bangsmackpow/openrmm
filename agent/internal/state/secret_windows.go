//go:build windows

package state

import (
	"encoding/base64"
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	cryptProtectUIForbidden = 0x1
	maxProtectedSecretBytes = 256 * 1024
)

var secretEntropy = []byte("OpenRMM agent identity v1")

func dpapiAvailable() bool { return true }

func dataBlob(data []byte) windows.DataBlob {
	if len(data) == 0 {
		return windows.DataBlob{}
	}
	return windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
}

func protectDeviceSecret(secret string) (string, error) {
	if secret == "" {
		return "", errors.New("empty device secret")
	}
	plain := []byte(secret)
	entropy := dataBlob(secretEntropy)
	var out windows.DataBlob
	if err := windows.CryptProtectData(
		&windows.DataBlob{Size: uint32(len(plain)), Data: &plain[0]},
		nil,
		&entropy,
		0,
		nil,
		cryptProtectUIForbidden,
		&out,
	); err != nil {
		return "", err
	}
	defer func() {
		if out.Data != nil {
			_, _ = windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
		}
	}()
	protected := unsafe.Slice(out.Data, int(out.Size))
	return base64.StdEncoding.EncodeToString(protected), nil
}

func unprotectDeviceSecret(encoded string) (string, error) {
	protected, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", fmt.Errorf("decode protected secret: %w", err)
	}
	if len(protected) == 0 || len(protected) > maxProtectedSecretBytes {
		return "", errors.New("invalid protected secret size")
	}
	entropy := dataBlob(secretEntropy)
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(
		&windows.DataBlob{Size: uint32(len(protected)), Data: &protected[0]},
		nil,
		&entropy,
		0,
		nil,
		cryptProtectUIForbidden,
		&out,
	); err != nil {
		return "", err
	}
	defer func() {
		if out.Data != nil {
			_, _ = windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
		}
	}()
	return string(unsafe.Slice(out.Data, int(out.Size))), nil
}
