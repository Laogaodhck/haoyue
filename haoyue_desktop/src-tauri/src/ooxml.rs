//! 应用内文档预览：把 Office Open XML（docx / xlsx / pptx）解析为可直接渲染的安全 HTML。
//!
//! 与 `src/main/ooxml-preview.ts` 输出结构完全对齐：
//! - 全部文本节点在拼 HTML 前做实体转义，解析结果不包含文档里的任何原始标签/脚本；
//! - 只读取正文所需的最小部件（document.xml / sharedStrings.xml / worksheets / slides）；
//! - 解析失败返回友好错误，不抛出到 IPC 层。

use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::sync::OnceLock;

use regex::Regex;

pub struct OfficePreview {
    pub kind: &'static str,
    pub content: String,
}

impl OfficePreview {
    fn html(content: String) -> Self {
        Self {
            kind: "html",
            content,
        }
    }
}

pub fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

pub fn decode_xml_entities(raw: &str) -> String {
    fn hex_re() -> &'static Regex {
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new(r"&#x([0-9a-fA-F]+);").unwrap())
    }
    fn dec_re() -> &'static Regex {
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new(r"&#(\d+);").unwrap())
    }
    fn safe_from_code_point(code: u32) -> String {
        if code > 0 && code <= 0x10_FFFF {
            char::from_u32(code).map(String::from).unwrap_or_default()
        } else {
            String::new()
        }
    }
    let step1 = hex_re().replace_all(raw, |caps: &regex::Captures| {
        let code =
            u32::from_str_radix(caps.get(1).map(|m| m.as_str()).unwrap_or(""), 16).unwrap_or(0);
        safe_from_code_point(code)
    });
    let step2 = dec_re().replace_all(&step1, |caps: &regex::Captures| {
        let code = caps
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .parse::<u32>()
            .unwrap_or(0);
        safe_from_code_point(code)
    });
    step2
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn extract_text_runs(xml: &str, pattern: &Regex) -> String {
    let mut text = String::new();
    for caps in pattern.captures_iter(xml) {
        if let Some(run) = caps.get(1) {
            text.push_str(&decode_xml_entities(run.as_str()));
        }
    }
    text
}

/// 每个部件先以 UTF-8 文本形式传入（便于单测直接构造），键名与 zip 内路径一致。
pub type OfficeFiles = HashMap<String, String>;

fn read_part<'a>(files: &'a OfficeFiles, name: &str) -> Option<&'a str> {
    files.get(name).map(|text| text.as_str())
}

// ---------- DOCX ----------

fn docx_paragraph_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<w:p[ >][\s\S]*?</w:p>").unwrap())
}
fn docx_text_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<w:t(?:\s[^>]*)?>([\s\S]*?)</w:t>").unwrap())
}
fn docx_style_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"<w:pStyle\s+w:val="([^"]+)""#).unwrap())
}
fn heading_style_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^heading\s*([1-6])$").unwrap())
}
fn digit_style_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(\d)$").unwrap())
}

pub fn preview_docx(files: &OfficeFiles) -> Result<OfficePreview, String> {
    let xml = read_part(files, "word/document.xml")
        .ok_or_else(|| "docx 缺少 word/document.xml，文件可能已损坏".to_string())?;
    let mut out: Vec<String> = Vec::new();
    let mut count = 0usize;
    for paragraph in docx_paragraph_re().find_iter(xml).map(|m| m.as_str()) {
        if count > 4000 {
            out.push("<p class=\"ooxml-truncated\">…文档过长，已截断预览</p>".into());
            break;
        }
        let style = docx_style_re()
            .captures(paragraph)
            .and_then(|caps| caps.get(1))
            .map(|m| m.as_str().to_lowercase())
            .unwrap_or_default();
        let text = extract_text_runs(paragraph, docx_text_re())
            .trim()
            .to_string();
        if text.is_empty() {
            continue;
        }
        count += 1;
        let heading_level = heading_style_re()
            .captures(&style)
            .or_else(|| digit_style_re().captures(&style))
            .and_then(|caps| caps.get(1))
            .and_then(|m| m.as_str().parse::<usize>().ok());
        if let Some(level) = heading_level {
            let level = level.clamp(1, 6);
            out.push(format!("<h{level}>{}</h{level}>", escape_html(&text)));
        } else if style.contains("title") {
            out.push(format!("<h1>{}</h1>", escape_html(&text)));
        } else {
            out.push(format!("<p>{}</p>", escape_html(&text)));
        }
    }
    if out.is_empty() {
        out.push("<p class=\"ooxml-empty\">（文档没有可提取的文字内容）</p>".into());
    }
    Ok(OfficePreview::html(out.join("\n")))
}

// ---------- XLSX ----------

fn sheet_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^xl/worksheets/sheet(\d+)\.xml$").unwrap())
}
fn slide_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^ppt/slides/slide(\d+)\.xml$").unwrap())
}
fn si_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<si>[\s\S]*?</si>").unwrap())
}
fn any_text_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<t(?:\s[^>]*)?>([\s\S]*?)</t>").unwrap())
}
fn row_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<row[ >][\s\S]*?</row>").unwrap())
}
fn cell_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<c(?:\s[^>]*)?(?:/>|>[\s\S]*?</c>)").unwrap())
}
fn cell_ref_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)r="([A-Z]+\d+)""#).unwrap())
}
fn cell_type_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"t="([^"]+)""#).unwrap())
}
fn cell_v_index_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<v>\s*(\d+)\s*</v>").unwrap())
}
fn cell_v_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<v>([\s\S]*?)</v>").unwrap())
}
fn column_letters_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^([A-Z]+)").unwrap())
}

fn column_index(cell_ref: &str) -> usize {
    let letters = column_letters_re()
        .captures(cell_ref)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_uppercase())
        .unwrap_or_default();
    let mut index: usize = 0;
    for ch in letters.chars() {
        index = index * 26 + (ch as usize - '@' as usize);
    }
    index.saturating_sub(1)
}

fn parse_shared_strings(xml: Option<&str>) -> Vec<String> {
    let Some(xml) = xml else {
        return Vec::new();
    };
    si_re()
        .find_iter(xml)
        .map(|m| extract_text_runs(m.as_str(), any_text_re()))
        .collect()
}

pub fn preview_xlsx(files: &OfficeFiles) -> Result<OfficePreview, String> {
    let mut sheet_names: Vec<(usize, String)> = files
        .keys()
        .filter_map(|name| {
            sheet_name_re()
                .captures(name)
                .and_then(|caps| caps.get(1))
                .and_then(|m| m.as_str().parse::<usize>().ok())
                .map(|number| (number, name.clone()))
        })
        .collect();
    if sheet_names.is_empty() {
        return Err("xlsx 缺少工作表数据，文件可能已损坏".into());
    }
    sheet_names.sort_by_key(|(number, _)| *number);
    let shared = parse_shared_strings(read_part(files, "xl/sharedStrings.xml"));
    let total_sheets = sheet_names.len();
    let mut sections: Vec<String> = Vec::new();

    for (sheet_index, (_, name)) in sheet_names.iter().take(12).enumerate() {
        let xml = read_part(files, name).unwrap_or("");
        let mut html: Vec<String> = Vec::new();
        let mut row_count = 0usize;
        for row in row_re().find_iter(xml).map(|m| m.as_str()) {
            if row_count >= 300 {
                html.push("<tr><td class=\"ooxml-truncated\">…其余行已截断</td></tr>".into());
                break;
            }
            let cells: Vec<&str> = cell_re().find_iter(row).map(|m| m.as_str()).collect();
            if cells.is_empty() {
                continue;
            }
            let mut cells_by_col: HashMap<usize, String> = HashMap::new();
            let mut max_col = 0usize;
            for cell in cells {
                let col = cell_ref_re()
                    .captures(cell)
                    .and_then(|caps| caps.get(1))
                    .map(|m| column_index(m.as_str()))
                    .unwrap_or(max_col);
                let cell_type = cell_type_re()
                    .captures(cell)
                    .and_then(|caps| caps.get(1))
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_else(|| "n".into());
                let value = if cell_type == "s" {
                    cell_v_index_re()
                        .captures(cell)
                        .and_then(|caps| caps.get(1))
                        .and_then(|m| m.as_str().parse::<usize>().ok())
                        .and_then(|index| shared.get(index).cloned())
                        .unwrap_or_default()
                } else if cell_type == "inlineStr" {
                    extract_text_runs(cell, any_text_re())
                } else {
                    extract_text_runs(cell, cell_v_re())
                };
                if col > 60 {
                    continue;
                }
                cells_by_col.insert(col, value);
                max_col = max_col.max(col + 1);
            }
            if max_col == 0 {
                continue;
            }
            let cells_html: Vec<String> = (0..max_col.min(61))
                .map(|col| {
                    let value = cells_by_col.get(&col).map(String::as_str).unwrap_or("");
                    format!("<td>{}</td>", escape_html(value))
                })
                .collect();
            html.push(format!("<tr>{}</tr>", cells_html.join("")));
            row_count += 1;
        }
        let title = if total_sheets > 1 {
            format!(
                "工作表 {}（{}/{}）",
                sheet_index + 1,
                sheet_index + 1,
                total_sheets
            )
        } else {
            format!("工作表 {}", sheet_index + 1)
        };
        let table_body = if html.is_empty() {
            "<tr><td class=\"ooxml-empty\">（空工作表）</td></tr>".to_string()
        } else {
            html.join("")
        };
        sections.push(format!(
            "<h4>{title}</h4><div class=\"ooxml-table-wrap\"><table class=\"ooxml-table\">{table_body}</table></div>"
        ));
    }
    Ok(OfficePreview::html(sections.join("\n")))
}

// ---------- PPTX ----------

fn ppt_paragraph_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<a:p>[\s\S]*?</a:p>").unwrap())
}
fn ppt_text_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<a:t(?:\s[^>]*)?>([\s\S]*?)</a:t>").unwrap())
}

pub fn preview_pptx(files: &OfficeFiles) -> Result<OfficePreview, String> {
    let mut slides: Vec<(usize, String)> = files
        .keys()
        .filter_map(|name| {
            slide_name_re()
                .captures(name)
                .and_then(|caps| caps.get(1))
                .and_then(|m| m.as_str().parse::<usize>().ok())
                .map(|number| (number, name.clone()))
        })
        .collect();
    if slides.is_empty() {
        return Err("pptx 缺少幻灯片数据，文件可能已损坏".into());
    }
    slides.sort_by_key(|(number, _)| *number);
    let total_slides = slides.len();
    let mut out: Vec<String> = Vec::new();
    for (index, (_, name)) in slides.iter().take(120).enumerate() {
        let xml = read_part(files, name).unwrap_or("");
        let lines: Vec<String> = ppt_paragraph_re()
            .find_iter(xml)
            .map(|m| extract_text_runs(m.as_str(), ppt_text_re()))
            .map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty())
            .enumerate()
            .map(|(line_index, line)| {
                if line_index == 0 {
                    format!("<h5>{}</h5>", escape_html(&line))
                } else {
                    format!("<p>{}</p>", escape_html(&line))
                }
            })
            .collect();
        let body = if lines.is_empty() {
            "<p class=\"ooxml-empty\">（此页没有文字）</p>".to_string()
        } else {
            lines.join("")
        };
        out.push(format!(
            "<section class=\"ooxml-slide\"><div class=\"ooxml-slide-index\">幻灯片 {} / {}</div>{body}</section>",
            index + 1,
            total_slides
        ));
    }
    Ok(OfficePreview::html(out.join("\n")))
}

// ---------- 入口 ----------

fn zip_part_needed(name: &str) -> bool {
    name == "word/document.xml"
        || name == "xl/sharedStrings.xml"
        || sheet_name_re().is_match(name)
        || slide_name_re().is_match(name)
}

/// 按扩展名分发预览；只解压正文所需的最小部件，避免超大嵌入图片/视频吃内存。
pub fn preview_office_buffer(extension: &str, buffer: &[u8]) -> Result<OfficePreview, String> {
    let ext = extension.to_lowercase();
    let mut archive = zip::ZipArchive::new(Cursor::new(buffer))
        .map_err(|_| "无法解压文档：文件不是有效的 Office 文档或已损坏".to_string())?;
    let names: Vec<String> = archive
        .file_names()
        .filter_map(|name| name.ok())
        .map(|name| name.into_owned())
        .collect();
    let mut files: OfficeFiles = HashMap::new();
    for name in names.into_iter().filter(|name| zip_part_needed(name)) {
        let Ok(mut entry) = archive.by_name(&name) else {
            continue;
        };
        let mut bytes = Vec::new();
        if entry.read_to_end(&mut bytes).is_ok() {
            files.insert(name, String::from_utf8_lossy(&bytes).to_string());
        }
    }
    match ext.as_str() {
        ".docx" => preview_docx(&files),
        ".xlsx" => preview_xlsx(&files),
        ".pptx" => preview_pptx(&files),
        other => Err(format!("不支持的文档类型：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(entries: &[(&str, &str)]) -> OfficeFiles {
        entries
            .iter()
            .map(|(name, content)| (name.to_string(), content.to_string()))
            .collect()
    }

    #[test]
    fn escapes_html_and_decodes_entities() {
        assert_eq!(
            escape_html("<script>\"a\"&'b'</script>"),
            "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;"
        );
        assert_eq!(
            decode_xml_entities("a &amp; b &lt;c&gt; &#65; &#x42; &quot;d&quot; &apos;e&apos;"),
            "a & b <c> A B \"d\" 'e'"
        );
        // 非法码点不 panic，直接丢弃
        assert_eq!(decode_xml_entities("x&#0;y&#x110000;z"), "xyz");
    }

    #[test]
    fn docx_builds_headings_paragraphs_and_escapes_scripts() {
        let xml = r#"<w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题 &amp; 概览</w:t></w:r></w:p>
            <w:p><w:r><w:t>正文 </w:t></w:r><w:r><w:t>&lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r></w:p>
            <w:p><w:r><w:t>  </w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>封面</w:t></w:r></w:p>
        </w:body>"#;
        let preview = preview_docx(&files(&[("word/document.xml", xml)])).unwrap();
        assert_eq!(preview.kind, "html");
        assert!(preview.content.contains("<h1>标题 &amp; 概览</h1>"));
        assert!(
            preview
                .content
                .contains("<p>正文 &lt;script&gt;alert(1)&lt;/script&gt;</p>")
        );
        assert!(!preview.content.contains("<script>"));
        assert!(preview.content.contains("<h1>封面</h1>"));
        assert_eq!(preview.content.matches("<p>").count(), 1);
    }

    #[test]
    fn docx_missing_part_and_empty_document() {
        assert!(preview_docx(&files(&[])).is_err());
        let empty = preview_docx(&files(&[("word/document.xml", "<w:body></w:body>")])).unwrap();
        assert!(empty.content.contains("ooxml-empty"));
    }

    #[test]
    fn xlsx_reads_shared_strings_inline_and_numbers_by_column() {
        let sheet = r#"<worksheet><sheetData>
            <row r="1">
                <c r="A1" t="s"><v>0</v></c>
                <c r="C1" t="inlineStr"><is><t>内联 &amp; 文本</t></is></c>
            </row>
            <row r="2"><c r="B2"><v>42</v></c></row>
        </sheetData></worksheet>"#;
        let shared =
            r#"<sst><si><t>共享</t></si><si><r><t>富</t></r><r><t>文本</t></r></si></sst>"#;
        let preview = preview_xlsx(&files(&[
            ("xl/worksheets/sheet1.xml", sheet),
            ("xl/sharedStrings.xml", shared),
        ]))
        .unwrap();
        assert!(preview.content.contains("<h4>工作表 1</h4>"));
        assert!(
            preview
                .content
                .contains("<tr><td>共享</td><td></td><td>内联 &amp; 文本</td></tr>")
        );
        assert!(preview.content.contains("<tr><td></td><td>42</td></tr>"));
    }

    #[test]
    fn xlsx_multi_sheet_titles_and_missing_sheet_error() {
        let sheet = "<worksheet><sheetData><row r=\"1\"><c r=\"A1\"><v>1</v></c></row></sheetData></worksheet>";
        let preview = preview_xlsx(&files(&[
            ("xl/worksheets/sheet2.xml", sheet),
            ("xl/worksheets/sheet1.xml", sheet),
        ]))
        .unwrap();
        assert!(preview.content.contains("工作表 1（1/2）"));
        assert!(preview.content.contains("工作表 2（2/2）"));
        assert!(preview_xlsx(&files(&[])).is_err());
    }

    #[test]
    fn pptx_renders_slide_sections() {
        let slide = r#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody>
            <a:p><a:r><a:t>年度 &lt;汇报&gt;</a:t></a:r></a:p>
            <a:p><a:r><a:t>第一点</a:t></a:r></a:p>
        </p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let preview = preview_pptx(&files(&[("ppt/slides/slide1.xml", slide)])).unwrap();
        assert!(preview.content.contains("幻灯片 1 / 1"));
        assert!(preview.content.contains("<h5>年度 &lt;汇报&gt;</h5>"));
        assert!(preview.content.contains("<p>第一点</p>"));
        assert!(preview_pptx(&files(&[])).is_err());
    }

    #[test]
    fn invalid_zip_or_unknown_extension_is_friendly_error() {
        assert!(preview_office_buffer(".docx", b"not a zip").is_err());
        assert!(preview_office_buffer(".doc", b"not a zip").is_err());
    }
}
