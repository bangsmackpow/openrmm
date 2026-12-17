//go:build !windows

package remote

import "errors"

type processHandle struct {
	pidValue int
	doneCh   chan struct{}
	waitErr  error
}

func (p *processHandle) pid() int              { return p.pidValue }
func (p *processHandle) done() <-chan struct{} { return p.doneCh }
func (p *processHandle) wait() error           { <-p.doneCh; return p.waitErr }
func (p *processHandle) kill() error           { return nil }

func launchProcess(string, []string, string, bool) (*processHandle, error) {
	return nil, errors.New("remote desktop sessions are only supported on Windows")
}
