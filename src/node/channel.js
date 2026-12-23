// The layout of the memory a hosted process (host.js) shares with the kernel,
// and the calls beyond Linux's that it makes. Used on both sides.
//
// The memory is the process's whole address space, as the kernel sees it: a
// system call's pointers are offsets into it. A channel is a thread's slot for
// one call at a time: its state, the call number, six arguments and the result.

export const PAGE = 4096;
/** Channel i's words (Int32) and numbers (Float64), at 64 + 128 * i bytes. */
export const channelAt = (i) => 64 + 128 * i;
export const IDLE = 0, REQUEST = 1, DONE = 2;
export const NR = 1;       // Int32 index: the call number
export const ARGS = 1;     // Float64 index of the first argument
export const RET = 7;      // Float64 index of the result

/** The main channel's data, for calls the process waits for. */
export const DATA = PAGE, DATA_SIZE = 2 << 20;
/** The reactor channel's: epoll_wait, while the process runs on. */
export const EVENTS = DATA + DATA_SIZE, EVENTS_SIZE = 64 << 10;
export const MEMORY_SIZE = EVENTS + EVENTS_SIZE;

export const MAIN = 0, REACTOR = 1;

/** Calls that save round trips, numbered far above Linux's. */
export const HOST_STAT_KIND = 5000;  // (path) -> 0 a file, 1 a directory, or -errno
export const HOST_READ_FILE = 5001;  // (path, buf, len) -> its size; the bytes are there if they fit
export const HOST_SPAWN = 5002;      // (json, len) -> pid
export const HOST_READ = 5003;       // (fd, buf, len): read, never waiting (EAGAIN)
export const HOST_WRITE = 5004;      // (fd, buf, len): write, never waiting
export const HOST_WRITE_FILE = 5005; // (path, flags, mode, buf, len) -> 0: open, write, close
export const HOST_GUEST = 5006;      // () -> 0: this process's next execve of node is to run the guest's own
