// Goroutines over several threads, a channel, garbage collection, and a
// goroutine that spins without calls, so stopping the world for the
// collector needs asynchronous preemption (tgkill with SIGURG).
package main

import (
	"fmt"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

type node struct{ l, r *node }

func tree(d int) *node {
	if d == 0 {
		return &node{}
	}
	return &node{tree(d - 1), tree(d - 1)}
}

func (n *node) count() int {
	if n.l == nil {
		return 1
	}
	return 1 + n.l.count() + n.r.count()
}

func main() {
	runtime.GOMAXPROCS(4)
	var stop atomic.Bool
	spins := make(chan int)
	go func() {
		n := 0
		for !stop.Load() {
			n++
		}
		spins <- n
	}()
	time.Sleep(time.Millisecond)

	sums := make(chan int)
	var wg sync.WaitGroup
	for i := 1; i <= 8; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			sums <- tree(n).count()
		}(i)
	}
	go func() { wg.Wait(); close(sums) }()
	var got []int
	for s := range sums {
		got = append(got, s)
	}
	sort.Ints(got)

	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	stop.Store(true)
	fmt.Println(got, ms.NumGC > 0, <-spins > 0)
}
