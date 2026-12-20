
use super::Value;

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn iso_from_ms(ms: f64) -> String {
    let ms = ms as i64;
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}

fn digits(text: &str, len: usize) -> Option<i64> {
    (text.len() == len && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok()).flatten()
}

/// shortcut: only ISO-8601 strings (what pi writes) parse; other formats `Date` accepts give NaN. Upgrade if a session holds one.
fn parse_iso(text: &str) -> Option<f64> {
    let (date, time) = match text.split_once('T') {
        Some((d, t)) => (d, Some(t)),
        None => (text, None),
    };
    let mut parts = date.split('-');
    let (y, m, d) = (digits(parts.next()?, 4)?, digits(parts.next()?, 2)?, digits(parts.next()?, 2)?);
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let mut ms = days_from_civil(y, m, d) * 86_400_000;
    if let Some(time) = time {
        let (clock, offset) = if let Some(clock) = time.strip_suffix('Z') {
            (clock, 0)
        } else {
            let at = time.rfind(['+', '-']).filter(|at| *at > 0)?;
            let sign = if time.as_bytes()[at] == b'-' { -1 } else { 1 };
            let (h, m) = time[at + 1..].split_once(':')?;
            (&time[..at], sign * (digits(h, 2)? * 60 + digits(m, 2)?))
        };
        let (hm, sec) = match clock.splitn(3, ':').collect::<Vec<_>>()[..] {
            [h, m] => ((digits(h, 2)?, digits(m, 2)?), "0"),
            [h, m, s] => ((digits(h, 2)?, digits(m, 2)?), s),
            _ => return None,
        };
        let (whole, frac) = sec.split_once('.').unwrap_or((sec, ""));
        let secs = if whole == "0" { 0 } else { digits(whole, 2)? };
        let frac_ms = if frac.is_empty() { 0 } else { digits(&format!("{frac:0<3}")[..3], 3).filter(|_| frac.bytes().all(|b| b.is_ascii_digit()))? };
        if hm.0 > 24 || hm.1 > 59 || secs > 59 {
            return None;
        }
        ms += (hm.0 * 3600 + hm.1 * 60 + secs) * 1000 + frac_ms - offset * 60_000;
    }
    Some(ms as f64)
}

pub fn date_time(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(n)) => *n,
        Some(Value::String(s)) => parse_iso(s).unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_round_trips() {
        for (ms, iso) in [
            (0.0, "1970-01-01T00:00:00.000Z"),
            (1_767_225_600_123.0, "2026-01-01T00:00:00.123Z"),
            (951_782_400_000.0, "2000-02-29T00:00:00.000Z"),
            (-1.0, "1969-12-31T23:59:59.999Z"),
            (4_102_444_799_999.0, "2099-12-31T23:59:59.999Z"),
        ] {
            assert_eq!(iso_from_ms(ms), iso);
            assert_eq!(date_time(Some(&Value::String(iso.to_owned()))), ms);
        }
    }

    #[test]
    fn parses_offsets_and_rejects_garbage() {
        let t = |s: &str| date_time(Some(&Value::String(s.to_owned())));
        assert_eq!(t("2026-01-01T01:00:00+01:00"), t("2026-01-01T00:00:00Z"));
        assert_eq!(t("2026-01-01"), t("2026-01-01T00:00:00.000Z"));
        assert!(t("yesterday").is_nan());
        assert!(date_time(None).is_nan());
    }
}
