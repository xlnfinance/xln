use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::admission::HandshakeBudget;
use super::reactor::{ReactorHandle, ReactorIngress};
use super::{RuntimeTransportError, SharedIngress, session_failed};

// Admission is CPU-heavy (ECDSA verification/signing plus X25519), while the
// socket reactors own already-authenticated peers. Keep enough bounded workers
// to admit a 5k peer burst without changing authentication or session ordering.
const MIN_HANDSHAKE_WORKERS: usize = 16;
const MAX_HANDSHAKE_WORKERS: usize = 64;
const SOCKET_REACTORS: usize = 8;
const HANDSHAKE_QUEUE: usize = 8_192;
pub(super) const MAX_INBOUND_SOCKETS: usize = 16_384;
const MAX_HANDSHAKE_TIME: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct Sockets {
    streams: BTreeMap<u64, TcpStream>,
    // One listener assigns serials and deadlines in the same order. Remove
    // the deadline before reactor handoff, so established sessions never age out.
    handshakes: BTreeMap<u64, Instant>,
}

impl Sockets {
    fn expire(&mut self, now: Instant) -> u64 {
        let mut count = 0;
        while let Some((&serial, &deadline)) = self.handshakes.first_key_value() {
            if deadline > now {
                break;
            }
            self.handshakes.remove(&serial);
            if let Some(stream) = self.streams.remove(&serial) {
                // Wake a worker even if the peer kept each individual read alive.
                let _ = stream.shutdown(Shutdown::Both);
                count += 1;
            }
        }
        count
    }

    // Queue only the serial. A queued handshake owns just one descriptor.
    fn try_queue(
        &mut self,
        tx: &SyncSender<u64>,
        serial: u64,
        stream: TcpStream,
        deadline: Instant,
    ) -> Result<bool, RuntimeTransportError> {
        if self.streams.len() >= MAX_INBOUND_SOCKETS {
            return Ok(false);
        }
        // A worker locks this same registry before looking up a received serial.
        match tx.try_send(serial) {
            Ok(()) => {
                self.streams.insert(serial, stream);
                self.handshakes.insert(serial, deadline);
                Ok(true)
            }
            Err(TrySendError::Full(_)) => Ok(false),
            Err(TrySendError::Disconnected(_)) => Err(RuntimeTransportError::Inbound(
                "handshake-workers-closed".into(),
            )),
        }
    }
}

pub(super) fn run(listener: TcpListener, shared: Arc<SharedIngress>, reactors: Vec<ReactorHandle>) {
    let reactor_ingress = reactors
        .iter()
        .map(|reactor| reactor.ingress.clone())
        .collect::<Vec<_>>();
    let (handshake_tx, handshake_rx) = sync_channel(HANDSHAKE_QUEUE);
    let handshake_rx = Arc::new(Mutex::new(handshake_rx));
    let handshakes = start_handshake_workers(Arc::clone(&shared), handshake_rx, reactor_ingress);
    let mut budget = HandshakeBudget::new(Instant::now());
    let mut sweep = Instant::now();
    while !shared.stop.load(Ordering::Acquire) {
        let now = Instant::now();
        if now >= sweep {
            let Ok(mut sockets) = shared.sockets.lock() else {
                set_fatal(&shared, "socket-lock");
                break;
            };
            let expired = sockets.expire(now);
            if expired > 0 {
                shared
                    .counters
                    .rejected_sessions
                    .fetch_add(expired, Ordering::Relaxed);
            }
            sweep = now + Duration::from_millis(10);
        }
        match listener.accept() {
            Ok((stream, _)) => {
                shared
                    .counters
                    .accepted_connections
                    .fetch_add(1, Ordering::Relaxed);
                match admit(&shared, &handshake_tx, stream, &mut budget, now) {
                    Ok(true) => {}
                    Ok(false) => {
                        shared
                            .counters
                            .rejected_sessions
                            .fetch_add(1, Ordering::Relaxed);
                    }
                    Err(_) if shared.stop.load(Ordering::Acquire) => break,
                    Err(error) => {
                        set_fatal(&shared, &error.to_string());
                        break;
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(1));
            }
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::Interrupted
                        | ErrorKind::ConnectionAborted
                        | ErrorKind::ConnectionReset
                ) =>
            {
                continue;
            }
            // ENFILE / EMFILE on Linux and macOS. Leave established sessions running.
            Err(error) if matches!(error.raw_os_error(), Some(23 | 24)) => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => {
                set_fatal(&shared, &format!("accept:{error}"));
                break;
            }
        }
    }
    close_registered_sockets(&shared);
    drop(handshake_tx);
    for worker in handshakes {
        if worker.join().is_err() {
            set_fatal(&shared, "handshake-worker-panicked");
        }
    }
    for reactor in &reactors {
        reactor.ingress.wake();
    }
    for reactor in reactors {
        if let Err(error) = reactor.join() {
            set_fatal(&shared, &error.to_string());
        }
    }
}

fn admit(
    shared: &SharedIngress,
    tx: &SyncSender<u64>,
    stream: TcpStream,
    budget: &mut HandshakeBudget,
    now: Instant,
) -> Result<bool, RuntimeTransportError> {
    // Identity is unknown until the signed hello. Every peer spends this budget.
    if !budget.take(now) {
        return Ok(false);
    }
    let serial = next_serial(shared)?;
    let deadline = now + shared.config.io_timeout.min(MAX_HANDSHAKE_TIME);
    shared
        .sockets
        .lock()
        .map_err(|_| RuntimeTransportError::Inbound("socket-lock".into()))?
        .try_queue(tx, serial, stream, deadline)
}

pub(super) fn start_reactors(shared: &Arc<SharedIngress>) -> Option<Vec<ReactorHandle>> {
    let mut reactors = Vec::with_capacity(SOCKET_REACTORS);
    for index in 0..SOCKET_REACTORS {
        match ReactorHandle::spawn(index, Arc::clone(shared)) {
            Ok(reactor) => reactors.push(reactor),
            Err(error) => {
                set_fatal(shared, &error.to_string());
                for reactor in &reactors {
                    reactor.ingress.wake();
                }
                for reactor in reactors {
                    let _ = reactor.join();
                }
                return None;
            }
        }
    }
    Some(reactors)
}

fn start_handshake_workers(
    shared: Arc<SharedIngress>,
    receiver: Arc<Mutex<Receiver<u64>>>,
    reactors: Vec<ReactorIngress>,
) -> Vec<JoinHandle<()>> {
    let worker_count = thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(MIN_HANDSHAKE_WORKERS)
        .clamp(MIN_HANDSHAKE_WORKERS, MAX_HANDSHAKE_WORKERS);
    (0..worker_count)
        .filter_map(|index| {
            let worker_shared = Arc::clone(&shared);
            let worker_receiver = Arc::clone(&receiver);
            let worker_reactors = reactors.clone();
            match thread::Builder::new()
                .name(format!("rrs-direct-handshake-{index}"))
                .spawn(move || {
                    loop {
                        let serial = match worker_receiver.lock() {
                            Ok(receiver) => match receiver.recv() {
                                Ok(job) => job,
                                Err(_) => return,
                            },
                            Err(_) => {
                                set_fatal(&worker_shared, "handshake-queue-lock");
                                return;
                            }
                        };
                        if worker_shared.stop.load(Ordering::Acquire) {
                            return;
                        }
                        match accept_queued(&worker_shared, serial) {
                            Ok(None) => continue,
                            Ok(Some(session)) => {
                                let reactor_index = usize::try_from(serial)
                                    .unwrap_or(0)
                                    .wrapping_rem(worker_reactors.len());
                                if let Err(error) =
                                    worker_reactors[reactor_index].submit(session, &worker_shared)
                                {
                                    remove_socket(&worker_shared, serial);
                                    session_failed(&worker_shared, &error);
                                }
                            }
                            Err(error) => {
                                if remove_socket(&worker_shared, serial)
                                    && !worker_shared.stop.load(Ordering::Acquire)
                                {
                                    session_failed(&worker_shared, &error);
                                }
                            }
                        }
                    }
                }) {
                Ok(worker) => Some(worker),
                Err(error) => {
                    set_fatal(&shared, &format!("handshake-worker-spawn:{error}"));
                    None
                }
            }
        })
        .collect()
}

fn accept_queued(
    shared: &Arc<SharedIngress>,
    serial: u64,
) -> Result<Option<super::session::AcceptedSession>, RuntimeTransportError> {
    let stream = {
        let mut sockets = shared
            .sockets
            .lock()
            .map_err(|_| RuntimeTransportError::Inbound("socket-lock".into()))?;
        let Some(&deadline) = sockets.handshakes.get(&serial) else {
            return Ok(None); // Already expired and counted by the listener.
        };
        if Instant::now() >= deadline {
            sockets.handshakes.remove(&serial);
            sockets.streams.remove(&serial);
            shared
                .counters
                .rejected_sessions
                .fetch_add(1, Ordering::Relaxed);
            return Ok(None);
        }
        sockets.streams[&serial]
            .try_clone()
            .map_err(|error| RuntimeTransportError::WebSocket(error.to_string()))?
    };
    super::session::accept(stream, serial, Arc::clone(shared)).map(Some)
}

pub(super) fn finish_handshake(
    shared: &SharedIngress,
    serial: u64,
) -> Result<(), RuntimeTransportError> {
    let deadline = shared
        .sockets
        .lock()
        .map_err(|_| RuntimeTransportError::Inbound("socket-lock".into()))?
        .handshakes
        .remove(&serial);
    if deadline.is_none_or(|until| Instant::now() >= until) {
        return Err(RuntimeTransportError::Handshake("hello-timeout".into()));
    }
    Ok(())
}

pub(super) fn register_socket(
    shared: &SharedIngress,
    stream: &TcpStream,
) -> Result<u64, RuntimeTransportError> {
    let serial = next_serial(shared)?;
    let clone = stream
        .try_clone()
        .map_err(|error| RuntimeTransportError::WebSocket(error.to_string()))?;
    shared
        .sockets
        .lock()
        .map_err(|_| RuntimeTransportError::Inbound("socket-lock".into()))?
        .streams
        .insert(serial, clone);
    Ok(serial)
}

fn next_serial(shared: &SharedIngress) -> Result<u64, RuntimeTransportError> {
    shared
        .socket_serial
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
            value.checked_add(1)
        })
        .map(|previous| previous + 1)
        .map_err(|_| RuntimeTransportError::Inbound("connection-id-overflow".into()))
}

pub(super) fn remove_socket(shared: &SharedIngress, serial: u64) -> bool {
    if let Ok(mut sockets) = shared.sockets.lock() {
        sockets.handshakes.remove(&serial);
        return sockets.streams.remove(&serial).is_some();
    }
    false
}

pub(super) fn close_registered_sockets(shared: &SharedIngress) {
    if let Ok(mut sockets) = shared.sockets.lock() {
        for socket in sockets.streams.values() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        // Workers stop without draining queued serials on shutdown.
        sockets.handshakes.clear();
        sockets.streams.clear();
    }
}

fn set_fatal(shared: &SharedIngress, error: &str) {
    shared.stop.store(true, Ordering::Release);
    if let Ok(mut slot) = shared.fatal_error.lock()
        && slot.is_none()
    {
        *slot = Some(error.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_handshake_queue_refuses_only_the_new_socket_and_expires_pending_work() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind test listener");
        let pair = || {
            let peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            (peer, listener.accept().unwrap().0)
        };
        let (_first, a) = pair();
        let (_second, b) = pair();
        let (_third, c) = pair();
        let (tx, rx) = sync_channel(1);
        let mut sockets = Sockets::default();
        let now = Instant::now();
        let until = now + MAX_HANDSHAKE_TIME;
        assert!(sockets.try_queue(&tx, 1, a, until).unwrap());
        assert!(!sockets.try_queue(&tx, 2, b, until).unwrap());
        assert_eq!(sockets.streams.len(), 1);
        assert_eq!(rx.try_recv().unwrap(), 1);
        assert!(sockets.try_queue(&tx, 3, c, until).unwrap());
        assert_eq!(sockets.expire(now), 0);
        assert_eq!(sockets.expire(until), 2);
        assert_eq!(sockets.expire(until), 0);
        assert!(sockets.streams.is_empty());
    }
}
