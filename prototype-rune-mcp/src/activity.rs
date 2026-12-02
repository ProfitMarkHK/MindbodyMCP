//! MCP activity model: timestamped samples, rolling average, smoothing curve,
//! and interval-bucketed series for the horizontal activity chart.

/// One sample of how hard the MCP was working.
#[derive(Clone, Copy, Debug)]
pub struct Sample {
    pub t_ms: u64,
    pub value: f32,
}

/// Selectable chart display interval; click cycles S10 -> M1 -> M10 -> S10.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Interval {
    #[default]
    S10,
    M1,
    M10,
}

pub const BUCKETS: usize = 48;

impl Interval {
    pub fn ms(self) -> u64 {
        match self {
            Interval::S10 => 10_000,
            Interval::M1 => 60_000,
            Interval::M10 => 600_000,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Interval::S10 => "10s",
            Interval::M1 => "1m",
            Interval::M10 => "10m",
        }
    }

    pub fn cycle(self) -> Interval {
        match self {
            Interval::S10 => Interval::M1,
            Interval::M1 => Interval::M10,
            Interval::M10 => Interval::S10,
        }
    }
}

/// Rolling average of `value` over samples within `window_ms` ending at `now_ms`.
/// This is the *sensitivity* fix: a single query no longer spikes full red.
pub fn rolling_average(samples: &[Sample], now_ms: u64, window_ms: u64) -> f32 {
    let start = now_ms.saturating_sub(window_ms);
    let mut sum = 0.0;
    let mut n = 0u32;
    for s in samples {
        if s.t_ms >= start && s.t_ms <= now_ms {
            sum += s.value;
            n += 1;
        }
    }
    if n == 0 { 0.0 } else { sum / n as f32 }
}

/// Smoothing curve applied after the rolling average so red ramps up on a
/// curve, not a cliff. smoothstep: slow start, slow saturate, full red at 1.
pub fn smooth_curve(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Bucket samples across `[now - interval, now]` into `n` slots (average per
/// slot, 0.0 for empty slots). Feeds the sideways-scrolling chart.
pub fn bucket_series(samples: &[Sample], now_ms: u64, interval_ms: u64, n: usize) -> Vec<f32> {
    let n = n.max(1);
    let start = now_ms.saturating_sub(interval_ms);
    let slot_ms = (interval_ms / n as u64).max(1);
    let mut sums = vec![0.0f32; n];
    let mut counts = vec![0u32; n];
    for s in samples {
        if s.t_ms < start || s.t_ms > now_ms {
            continue;
        }
        let idx = (((s.t_ms - start) / slot_ms) as usize).min(n - 1);
        sums[idx] += s.value;
        counts[idx] += 1;
    }
    (0..n)
        .map(|i| {
            if counts[i] == 0 {
                0.0
            } else {
                sums[i] / counts[i] as f32
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_cycles_10s_1m_10m_10s() {
        assert_eq!(Interval::S10.cycle(), Interval::M1);
        assert_eq!(Interval::M1.cycle(), Interval::M10);
        assert_eq!(Interval::M10.cycle(), Interval::S10);
        assert_eq!(Interval::S10.ms(), 10_000);
        assert_eq!(Interval::M1.ms(), 60_000);
        assert_eq!(Interval::M10.ms(), 600_000);
    }

    #[test]
    fn rolling_average_smooths_single_spike() {
        let mut s = Vec::new();
        for i in 0..100u64 {
            s.push(Sample {
                t_ms: i * 100,
                value: 0.0,
            });
        }
        // one query = one 1.0 sample in a 1s rolling window of zeros
        s.push(Sample {
            t_ms: 10_000,
            value: 1.0,
        });
        let raw = 1.0;
        let smoothed = rolling_average(&s, 10_000, 1_000);
        assert!(
            smoothed < raw,
            "single spike not full-scale: {smoothed} < {raw}"
        );
        assert!(smoothed > 0.0);
        assert!(
            smooth_curve(smoothed) < smooth_curve(raw),
            "curve reduces sensitivity"
        );
        assert_eq!(smooth_curve(0.0), 0.0);
        assert!((smooth_curve(1.0) - 1.0).abs() < 1e-6, "full red reachable");
        // curve is slow-start: small inputs map lower
        assert!(smooth_curve(0.3) < 0.3);
    }

    #[test]
    fn buckets_span_interval_and_preserve_peaks() {
        let now = 1_000_000u64;
        let s = vec![
            Sample {
                t_ms: now,
                value: 1.0,
            },
            Sample {
                t_ms: now.saturating_sub(5_000),
                value: 0.5,
            },
        ];
        let b = bucket_series(&s, now, Interval::S10.ms(), BUCKETS);
        assert_eq!(b.len(), BUCKETS);
        assert!(
            (b[BUCKETS - 1] - 1.0).abs() < 1e-6,
            "latest sample in last bucket"
        );
        assert!(b.iter().sum::<f32>() > 1.0, "both samples represented");
        // empty history -> all zeros
        assert!(
            bucket_series(&[], now, Interval::S10.ms(), BUCKETS)
                .iter()
                .all(|v| *v == 0.0)
        );
    }
}
