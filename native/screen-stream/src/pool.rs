//! 极简常驻线程池：避免在 Windows 上每帧重复 `CreateThread` / `ExitThread` 消耗 6–9ms。

use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;

struct Dispatch {
    generation: u64,
    total_items: usize,
    workers_used: usize,
    /// 指向栈上闭包对象的原始指针；主线程在本轮 `remaining == 0` 之前绝不返回，生命周期严格成立。
    job_ptr: usize,
    job_vtable: usize,
    remaining: usize,
}

struct WorkPool {
    worker_count: usize,
    run_lock: Mutex<()>,
    state: Mutex<Dispatch>,
    cv_start: Condvar,
    cv_done: Condvar,
}

impl WorkPool {
    fn new(worker_count: usize) -> Arc<Self> {
        let pool = Arc::new(Self {
            worker_count,
            run_lock: Mutex::new(()),
            state: Mutex::new(Dispatch {
                generation: 0,
                total_items: 0,
                workers_used: 0,
                job_ptr: 0,
                job_vtable: 0,
                remaining: 0,
            }),
            cv_start: Condvar::new(),
            cv_done: Condvar::new(),
        });

        for idx in 1..worker_count {
            let p = Arc::clone(&pool);
            let _ = thread::Builder::new()
                .name(format!("enso-ss-w{idx}"))
                .spawn(move || p.worker_loop(idx));
        }
        pool
    }

    fn worker_loop(&self, worker_idx: usize) {
        let mut last_gen = 0u64;
        loop {
            let (total_items, workers_used, job_ptr, job_vtable) = {
                let mut guard = self.state.lock().unwrap();
                while guard.generation == last_gen {
                    guard = self.cv_start.wait(guard).unwrap();
                }
                last_gen = guard.generation;
                if worker_idx >= guard.workers_used {
                    continue;
                }
                (
                    guard.total_items,
                    guard.workers_used,
                    guard.job_ptr,
                    guard.job_vtable,
                )
            };

            let (start, count) = range_for(worker_idx, workers_used, total_items);
            if count > 0 {
                // SAFETY: 主线程在 `remaining == 0` 前不会释放闭包引用，此处仅只读共享调用
                let f: &(dyn Fn(usize, usize) + Send + Sync) =
                    unsafe { std::mem::transmute([job_ptr, job_vtable]) };
                f(start, count);
            }

            let mut guard = self.state.lock().unwrap();
            guard.remaining -= 1;
            if guard.remaining == 0 {
                self.cv_done.notify_one();
            }
        }
    }

    fn run<F>(&self, total_items: usize, min_per_worker: usize, f: F)
    where
        F: Fn(usize, usize) + Send + Sync,
    {
        if total_items == 0 {
            return;
        }
        let max_by_work = (total_items / min_per_worker.max(1)).max(1);
        let workers_used = self.worker_count.min(max_by_work);
        if workers_used <= 1 {
            f(0, total_items);
            return;
        }

        // Serialize concurrent callers so only one stack closure is ever active in `Dispatch`.
        let _serial = self.run_lock.lock().unwrap();

        let trait_obj: &(dyn Fn(usize, usize) + Send + Sync) = &f;
        let [job_ptr, job_vtable]: [usize; 2] = unsafe { std::mem::transmute(trait_obj) };

        {
            let mut guard = self.state.lock().unwrap();
            guard.total_items = total_items;
            guard.workers_used = workers_used;
            guard.job_ptr = job_ptr;
            guard.job_vtable = job_vtable;
            guard.remaining = workers_used - 1;
            guard.generation = guard.generation.wrapping_add(1);
            self.cv_start.notify_all();
        }

        let (start0, count0) = range_for(0, workers_used, total_items);
        if count0 > 0 {
            f(start0, count0);
        }

        let mut guard = self.state.lock().unwrap();
        while guard.remaining > 0 {
            guard = self.cv_done.wait(guard).unwrap();
        }
        guard.job_ptr = 0;
        guard.job_vtable = 0;
    }
}

#[inline]
fn range_for(worker_idx: usize, workers: usize, total: usize) -> (usize, usize) {
    let chunk = total.div_ceil(workers);
    let start = worker_idx * chunk;
    if start >= total {
        return (total, 0);
    }
    (start, (total - start).min(chunk))
}

static POOL: OnceLock<Arc<WorkPool>> = OnceLock::new();

fn global_pool() -> &'static Arc<WorkPool> {
    POOL.get_or_init(|| {
        let count = thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .clamp(1, 8);
        WorkPool::new(count)
    })
}

/// 将 `0..total_items` 分片到常驻线程池并行执行（`min_per_worker` 控制最小并行粒度）。
pub fn parallel_for_chunks<F>(total_items: usize, min_per_worker: usize, f: F)
where
    F: Fn(usize, usize) + Send + Sync,
{
    global_pool().run(total_items, min_per_worker, f);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn parallel_pool_covers_every_item_exactly_once() {
        let total = 1000usize;
        let hits: Vec<AtomicUsize> = (0..total).map(|_| AtomicUsize::new(0)).collect();
        parallel_for_chunks(total, 32, |start, count| {
            for slot in &hits[start..start + count] {
                slot.fetch_add(1, Ordering::Relaxed);
            }
        });
        assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1));
    }

    #[test]
    fn parallel_pool_is_safe_under_concurrent_callers() {
        let handles: Vec<_> = (0..4)
            .map(|_| {
                thread::spawn(|| {
                    for _ in 0..32 {
                        let total = 512usize;
                        let hits: Vec<AtomicUsize> =
                            (0..total).map(|_| AtomicUsize::new(0)).collect();
                        parallel_for_chunks(total, 32, |start, count| {
                            for slot in &hits[start..start + count] {
                                slot.fetch_add(1, Ordering::Relaxed);
                            }
                        });
                        assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1));
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
    }
}
