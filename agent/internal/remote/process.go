package remote

// processHandle tracks one launched GoVNC server process. Platform launchers
// populate waitErr in a goroutine and close doneCh when cmd.Wait returns.
type processHandle struct {
	pidValue int
	doneCh   chan struct{}
	waitErr  error
	killFn   func() error
}

func (p *processHandle) pid() int              { return p.pidValue }
func (p *processHandle) done() <-chan struct{} { return p.doneCh }
func (p *processHandle) wait() error           { <-p.doneCh; return p.waitErr }
func (p *processHandle) kill() error {
	if p.killFn != nil {
		return p.killFn()
	}
	return nil
}
