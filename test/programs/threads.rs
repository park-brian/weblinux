// Threads, a channel, a sorted map, formatting and a caught panic.
use std::{collections::BTreeMap, panic, sync::mpsc, thread};

fn main() {
    let (tx, rx) = mpsc::channel();
    for i in 0..4u64 {
        let tx = tx.clone();
        thread::spawn(move || tx.send((0..1000).map(|x| x * i).sum::<u64>()).unwrap());
    }
    drop(tx);
    let mut words = BTreeMap::new();
    for w in "b a b".split(' ') { *words.entry(w).or_insert(0) += 1; }
    panic::set_hook(Box::new(|_| ()));
    let caught = panic::catch_unwind(|| [1, 2][std::env::args().count() + 1]).is_err();
    println!("{} {:?} {:.4} {}", rx.iter().sum::<u64>(), words, 2f64.sqrt(), caught);
}
