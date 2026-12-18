//! The "Find in Blueprints" search data a Blueprint saves in its asset registry
//! tags (`FiBData`), decoded into the tree it stands for.
//!
//! FindInBlueprintManager.cpp writes it as one string: every byte as a character
//! one above it (`BytesToString`), holding a version (int32, absent from
//! `UnversionedFiBData`), the byte size of a lookup table, the table
//! (`TMap<int32, FText>`), then JSON in plain text whose keys and string values
//! are indices into the table.

use super::archive::Val;

/// FFortniteMainBranchObjectVersion::AddDevNotesToFText: a base text carries its
/// developer notes after its source string from this version on.
pub const ADD_DEV_NOTES_TO_FTEXT: i32 = 260;

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
    notes: bool,
}

type Res<T> = Result<T, String>;

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Res<&[u8]> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.b.len()).ok_or("FiB lookup table cut short")?;
        let s = &self.b[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn arr<const N: usize>(&mut self) -> Res<[u8; N]> {
        Ok(self.take(N)?.try_into().unwrap())
    }
    fn i8(&mut self) -> Res<i8> {
        Ok(self.arr::<1>()?[0] as i8)
    }
    fn u8(&mut self) -> Res<u8> {
        Ok(self.arr::<1>()?[0])
    }
    fn i32(&mut self) -> Res<i32> {
        Ok(i32::from_le_bytes(self.arr()?))
    }
    fn i64(&mut self) -> Res<i64> {
        Ok(i64::from_le_bytes(self.arr()?))
    }
    fn u64(&mut self) -> Res<u64> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    fn f32(&mut self) -> Res<f32> {
        Ok(f32::from_le_bytes(self.arr()?))
    }
    fn f64(&mut self) -> Res<f64> {
        Ok(f64::from_le_bytes(self.arr()?))
    }
    fn bool(&mut self) -> Res<bool> {
        Ok(self.i32()? != 0)
    }
    fn fstring(&mut self) -> Res<String> {
        let n = self.i32()?;
        let s = if n < 0 {
            let units: Vec<u16> =
                self.take(n.unsigned_abs() as usize * 2)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            String::from_utf16_lossy(&units)
        } else {
            self.take(n as usize)?.iter().map(|&c| c as char).collect()
        };
        Ok(s.trim_end_matches('\0').to_string())
    }

    /// FFormatArgumentValue: Int, UInt, Float, Double, Text, Gender.
    fn argument(&mut self) -> Res<String> {
        Ok(match self.i8()? {
            0 => self.i64()?.to_string(),
            1 | 5 => self.u64()?.to_string(),
            2 => self.f32()?.to_string(),
            3 => self.f64()?.to_string(),
            4 => self.text()?,
            t => return Err(format!("FiB: unknown format argument type {t}")),
        })
    }

    /// FTextHistory_FormatNumber: the value, maybe its formatting options, the culture.
    fn number(&mut self) -> Res<String> {
        let v = self.argument()?;
        if self.bool()? {
            self.take(4 + 4 + 1 + 16)?; // AlwaysSign, UseGrouping, RoundingMode, four digit counts
        }
        self.fstring()?;
        Ok(v)
    }

    /// An FText, as the text it displays (formats filled in, dates left as a
    /// placeholder: search data never holds one that matters).
    fn text(&mut self) -> Res<String> {
        self.i32()?; // flags
        let kind = self.i8()?;
        Ok(match kind {
            -1 => {
                if self.bool()? {
                    self.fstring()?
                } else {
                    String::new()
                }
            }
            0 => {
                self.fstring()?; // namespace
                self.fstring()?; // key
                let source = self.fstring()?;
                if self.notes {
                    self.fstring()?;
                }
                source
            }
            1..=3 => {
                let mut format = self.text()?;
                let count = self.i32()?;
                for i in 0..count.max(0) {
                    let (name, value) = match kind {
                        1 => (self.fstring()?, self.argument()?),
                        2 => (i.to_string(), self.argument()?),
                        _ => {
                            let name = self.fstring()?;
                            let value = match self.u8()? {
                                0 => self.i64()?.to_string(),
                                2 => self.f32()?.to_string(),
                                3 => self.f64()?.to_string(),
                                4 => self.text()?,
                                5 => self.u8()?.to_string(),
                                t => return Err(format!("FiB: unknown format argument type {t}")),
                            };
                            (name, value)
                        }
                    };
                    format = format.replace(&format!("{{{name}}}"), &value);
                }
                format
            }
            4 | 5 => self.number()?,
            6 => {
                self.fstring()?; // currency code
                self.number()?
            }
            7 | 8 => {
                self.i64()?;
                self.i8()?;
                self.fstring()?;
                self.fstring()?;
                "(date)".into()
            }
            9 => {
                self.i64()?;
                let date_style = self.i8()?;
                self.i8()?;
                if date_style == 5 {
                    self.fstring()?; // custom pattern
                }
                self.fstring()?;
                self.fstring()?;
                "(date)".into()
            }
            10 => {
                let t = self.text()?;
                self.u8()?;
                t
            }
            11 => {
                let table = self.fstring()?;
                let key = self.fstring()?;
                format!("{table}:{key}")
            }
            k => return Err(format!("FiB: unknown text kind {k}")),
        })
    }
}

/// The tag's bytes: each character one above the byte it stands for.
fn bytes_of(chars: &[char]) -> Vec<u8> {
    chars.iter().map(|&c| (c as u32).wrapping_sub(1) as u8).collect()
}

fn table(chars: &[char], versioned: bool, notes: bool) -> Res<(Vec<(i32, String)>, usize)> {
    let head = if versioned { 8 } else { 4 };
    if chars.len() < head {
        return Err("FiB data cut short".into());
    }
    let header = bytes_of(&chars[..head]);
    let size = i32::from_le_bytes(header[head - 4..head].try_into().unwrap());
    let end = usize::try_from(size).ok().map(|s| head + s).filter(|&e| e <= chars.len()).ok_or("FiB data cut short")?;
    let lut = bytes_of(&chars[head..end]);
    let mut r = Reader { b: &lut, at: 0, notes };
    let mut out = Vec::new();
    for _ in 0..r.i32()?.max(0) {
        let key = r.i32()?;
        out.push((key, r.text()?));
    }
    if r.at != lut.len() {
        return Err("FiB lookup table not read to its end".into());
    }
    Ok((out, end))
}

fn to_val(v: &serde_json::Value, lut: &std::collections::HashMap<i32, String>) -> Val {
    let look = |s: &str| s.parse::<i32>().ok().and_then(|k| lut.get(&k)).cloned().unwrap_or_else(|| s.to_string());
    match v {
        serde_json::Value::Object(m) => Val::Map(m.iter().map(|(k, x)| (look(k), to_val(x, lut))).collect()),
        serde_json::Value::Array(a) => Val::List(a.iter().map(|x| to_val(x, lut)).collect()),
        serde_json::Value::String(s) => Val::Str(look(s)),
        serde_json::Value::Bool(b) => Val::Bool(*b),
        serde_json::Value::Number(n) => n.as_i64().map(Val::Int).unwrap_or_else(|| Val::Float(n.as_f64().unwrap_or(0.0))),
        serde_json::Value::Null => Val::Null,
    }
}

/// The search data as the tree it describes. `fortnite_version` is the
/// package's FFortniteMainBranchObjectVersion, which decides how its texts were
/// written; the other layout is tried too, as the tag may be older than the save.
pub fn decode(value: &str, versioned: bool, fortnite_version: i32) -> Res<Val> {
    let chars: Vec<char> = value.chars().collect();
    let notes = fortnite_version >= ADD_DEV_NOTES_TO_FTEXT;
    let (entries, end) = table(&chars, versioned, notes).or_else(|e| table(&chars, versioned, !notes).map_err(|_| e))?;
    let json: String = chars[end..].iter().collect();
    let parsed: serde_json::Value = serde_json::from_str(&json).map_err(|e| format!("FiB JSON: {e}"))?;
    Ok(to_val(&parsed, &entries.into_iter().collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fstr(out: &mut Vec<u8>, s: &str) {
        if s.is_empty() {
            out.extend(0i32.to_le_bytes());
            return;
        }
        out.extend((s.len() as i32 + 1).to_le_bytes());
        out.extend(s.as_bytes());
        out.push(0);
    }

    fn base(out: &mut Vec<u8>, s: &str, notes: bool) {
        out.extend(8i32.to_le_bytes());
        out.push(0);
        fstr(out, "FindInBlueprintManager");
        fstr(out, s);
        fstr(out, s);
        if notes {
            fstr(out, "");
        }
    }

    fn encode(lut: &[u8], json: &str) -> String {
        let mut bytes = 3i32.to_le_bytes().to_vec();
        bytes.extend((lut.len() as i32).to_le_bytes());
        bytes.extend(lut);
        let mut s: String = bytes.iter().map(|&b| char::from_u32(b as u32 + 1).unwrap()).collect();
        s.push_str(json);
        s
    }

    /// The layout of BP_ContainerVFX_ImpactBasic's tag, both before and after a
    /// 5.8 save added developer notes to every base text.
    #[test]
    fn search_data_decodes_to_its_tree() {
        for notes in [false, true] {
            let mut lut = 3i32.to_le_bytes().to_vec();
            for (k, s) in [(0, "Uber"), (1, "Name")] {
                lut.extend((k as i32).to_le_bytes());
                base(&mut lut, s, notes);
            }
            // A named format: "{A} graph" with A = "Event".
            lut.extend(2i32.to_le_bytes());
            lut.extend(0i32.to_le_bytes());
            lut.push(1);
            base(&mut lut, "{A} graph", notes);
            lut.extend(1i32.to_le_bytes());
            fstr(&mut lut, "A");
            lut.push(4);
            lut.extend(0i32.to_le_bytes());
            lut.push(0xff); // culture invariant
            lut.extend(1i32.to_le_bytes());
            fstr(&mut lut, "Event");
            let tag = encode(&lut, r#"{"0":[{"1":"2"}]}"#);
            let v = decode(&tag, true, if notes { 260 } else { 259 }).unwrap();
            assert_eq!(
                v,
                Val::Map(vec![("Uber".into(), Val::List(vec![Val::Map(vec![("Name".into(), Val::Str("Event graph".into()))])]))])
            );
            // A package version that disagrees with the tag still reads it.
            assert!(decode(&tag, true, if notes { 0 } else { 999 }).is_ok());
        }
    }
}
