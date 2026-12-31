package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var errNoChrome = errors.New("no chromium browser available")

// ---------------------------------------------------------------------------
// Markdown parsing shared by the Word and PDF exporters
// ---------------------------------------------------------------------------

type exportRun struct {
	Text      string
	Bold      bool
	Italic    bool
	Underline bool
	Strike    bool
	Code      bool
	Link      string
	Mention   bool
}

type exportItem struct {
	Runs    []exportRun
	Checked bool
}

type exportBlock struct {
	Kind   string // h1..h4, p, quote, code, hr, ul, ol, task, table
	Runs   []exportRun
	Items  []exportItem
	Lines  []string
	Text   string
	Header []string
	Rows   [][]string
}

var exportHeadingRe = regexp.MustCompile(`^(#{1,4})\s+(.*)$`)
var exportTaskRe = regexp.MustCompile(`^[-*]\s+\[([ xX]?)\]\s*(.*)$`)
var exportULRe = regexp.MustCompile(`^[-*]\s+(.*)$`)
var exportOLRe = regexp.MustCompile(`^\d+\.\s+(.*)$`)
var exportTableSepRe = regexp.MustCompile(`^\s*\|?\s*:?-{2,}`)
var exportHRRe = regexp.MustCompile(`^---+$`)

func parseExportInlineStyled(text string, base exportRun) []exportRun {
	base.Text = ""
	out := []exportRun{}
	var buf strings.Builder
	flush := func() {
		if buf.Len() > 0 {
			r := base
			r.Text = buf.String()
			out = append(out, r)
			buf.Reset()
		}
	}
	i := 0
	for i < len(text) {
		if text[i] == '`' {
			if end := strings.IndexByte(text[i+1:], '`'); end > 0 {
				flush()
				r := base
				r.Code = true
				r.Text = text[i+1 : i+1+end]
				out = append(out, r)
				i = i + 1 + end + 1
				continue
			}
		}
		if text[i] == '[' {
			if close := strings.Index(text[i+1:], "]("); close >= 0 {
				labelEnd := i + 1 + close
				rest := text[labelEnd+2:]
				if p := strings.IndexByte(rest, ')'); p >= 0 {
					href := rest[:p]
					flush()
					inner := parseExportInlineStyled(text[i+1:labelEnd], base)
					for _, r := range inner {
						if strings.HasPrefix(href, "etone://") {
							r.Mention = true
						} else if href != "" {
							r.Link = href
						}
						out = append(out, r)
					}
					i = labelEnd + 2 + p + 1
					continue
				}
			}
		}
		matched := false
		for _, mk := range []string{"***", "**", "__", "~~", "*"} {
			if !strings.HasPrefix(text[i:], mk) {
				continue
			}
			start := i + len(mk)
			if start >= len(text) {
				continue
			}
			endRel := strings.Index(text[start:], mk)
			if endRel <= 0 {
				continue
			}
			end := start + endRel
			inner := text[start:end]
			if inner == "" || strings.TrimSpace(inner) == "" {
				continue
			}
			flush()
			nb := base
			switch mk {
			case "***":
				nb.Bold, nb.Italic = true, true
			case "**":
				nb.Bold = true
			case "__":
				nb.Underline = true
			case "~~":
				nb.Strike = true
			case "*":
				nb.Italic = true
			}
			out = append(out, parseExportInlineStyled(inner, nb)...)
			i = end + len(mk)
			matched = true
			break
		}
		if matched {
			continue
		}
		buf.WriteByte(text[i])
		i++
	}
	flush()
	return out
}

func parseExportInline(text string) []exportRun {
	return parseExportInlineStyled(text, exportRun{})
}

func splitExportTableRow(line string) []string {
	s := strings.TrimSpace(line)
	s = strings.TrimPrefix(s, "|")
	s = strings.TrimSuffix(s, "|")
	parts := strings.Split(s, "|")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func parseExportBlocks(md string) []exportBlock {
	md = strings.ReplaceAll(md, "\r\n", "\n")
	lines := strings.Split(md, "\n")
	blocks := []exportBlock{}
	i := 0
	for i < len(lines) {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			i++
			continue
		}
		if strings.HasPrefix(trimmed, "```") {
			i++
			code := []string{}
			for i < len(lines) && !strings.HasPrefix(strings.TrimSpace(lines[i]), "```") {
				code = append(code, lines[i])
				i++
			}
			if i < len(lines) {
				i++
			}
			blocks = append(blocks, exportBlock{Kind: "code", Text: strings.Join(code, "\n")})
			continue
		}
		if exportHRRe.MatchString(trimmed) {
			blocks = append(blocks, exportBlock{Kind: "hr"})
			i++
			continue
		}
		if strings.Contains(line, "|") && i+1 < len(lines) && exportTableSepRe.MatchString(lines[i+1]) {
			header := splitExportTableRow(line)
			i += 2
			rows := [][]string{}
			for i < len(lines) && strings.Contains(lines[i], "|") && strings.TrimSpace(lines[i]) != "" && strings.HasPrefix(strings.TrimSpace(lines[i]), "|") {
				rows = append(rows, splitExportTableRow(lines[i]))
				i++
			}
			blocks = append(blocks, exportBlock{Kind: "table", Header: header, Rows: rows})
			continue
		}
		if m := exportHeadingRe.FindStringSubmatch(line); m != nil {
			blocks = append(blocks, exportBlock{Kind: "h" + strconv.Itoa(len(m[1])), Runs: parseExportInline(m[2])})
			i++
			continue
		}
		if strings.HasPrefix(trimmed, ">") {
			quoteLines := []string{}
			for i < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[i]), ">") {
				q := strings.TrimSpace(lines[i])
				q = strings.TrimPrefix(q, ">")
				q = strings.TrimPrefix(q, " ")
				quoteLines = append(quoteLines, q)
				i++
			}
			blocks = append(blocks, exportBlock{Kind: "quote", Lines: quoteLines})
			continue
		}
		if exportTaskRe.MatchString(trimmed) {
			items := []exportItem{}
			for i < len(lines) {
				m := exportTaskRe.FindStringSubmatch(strings.TrimSpace(lines[i]))
				if m == nil {
					break
				}
				items = append(items, exportItem{
					Runs:    parseExportInline(m[2]),
					Checked: strings.EqualFold(m[1], "x"),
				})
				i++
			}
			blocks = append(blocks, exportBlock{Kind: "task", Items: items})
			continue
		}
		if exportULRe.MatchString(trimmed) {
			items := []exportItem{}
			for i < len(lines) && exportULRe.MatchString(strings.TrimSpace(lines[i])) && !exportTaskRe.MatchString(strings.TrimSpace(lines[i])) {
				m := exportULRe.FindStringSubmatch(strings.TrimSpace(lines[i]))
				items = append(items, exportItem{Runs: parseExportInline(m[1])})
				i++
			}
			blocks = append(blocks, exportBlock{Kind: "ul", Items: items})
			continue
		}
		if exportOLRe.MatchString(trimmed) {
			items := []exportItem{}
			for i < len(lines) && exportOLRe.MatchString(strings.TrimSpace(lines[i])) {
				m := exportOLRe.FindStringSubmatch(strings.TrimSpace(lines[i]))
				items = append(items, exportItem{Runs: parseExportInline(m[1])})
				i++
			}
			blocks = append(blocks, exportBlock{Kind: "ol", Items: items})
			continue
		}
		blocks = append(blocks, exportBlock{Kind: "p", Runs: parseExportInline(line)})
		i++
	}
	return blocks
}

// ---------------------------------------------------------------------------
// HTML rendering (used for PDF export)
// ---------------------------------------------------------------------------

func renderRunsHTML(runs []exportRun) string {
	var b strings.Builder
	for _, r := range runs {
		content := html.EscapeString(r.Text)
		if r.Code {
			content = "<code>" + content + "</code>"
		}
		if r.Italic {
			content = "<em>" + content + "</em>"
		}
		if r.Bold {
			content = "<strong>" + content + "</strong>"
		}
		if r.Underline {
			content = "<u>" + content + "</u>"
		}
		if r.Strike {
			content = "<del>" + content + "</del>"
		}
		if r.Mention {
			content = `<span class="mention">` + content + `</span>`
		}
		if r.Link != "" && (strings.HasPrefix(r.Link, "http://") || strings.HasPrefix(r.Link, "https://")) {
			content = `<a href="` + html.EscapeString(r.Link) + `">` + content + `</a>`
		}
		b.WriteString(content)
	}
	return b.String()
}

func renderExportBlocksHTML(blocks []exportBlock) string {
	var b strings.Builder
	for _, blk := range blocks {
		switch blk.Kind {
		case "h1", "h2", "h3", "h4":
			level := blk.Kind[1:]
			b.WriteString("<h" + level + ">" + renderRunsHTML(blk.Runs) + "</h" + level + ">\n")
		case "p":
			b.WriteString("<p>" + renderRunsHTML(blk.Runs) + "</p>\n")
		case "quote":
			b.WriteString("<blockquote>")
			for idx, line := range blk.Lines {
				if idx > 0 {
					b.WriteString("<br>")
				}
				b.WriteString(renderRunsHTML(parseExportInline(line)))
			}
			b.WriteString("</blockquote>\n")
		case "code":
			b.WriteString("<pre><code>" + html.EscapeString(blk.Text) + "</code></pre>\n")
		case "hr":
			b.WriteString("<hr>\n")
		case "ul":
			b.WriteString("<ul>")
			for _, it := range blk.Items {
				b.WriteString("<li>" + renderRunsHTML(it.Runs) + "</li>")
			}
			b.WriteString("</ul>\n")
		case "ol":
			b.WriteString("<ol>")
			for _, it := range blk.Items {
				b.WriteString("<li>" + renderRunsHTML(it.Runs) + "</li>")
			}
			b.WriteString("</ol>\n")
		case "task":
			b.WriteString(`<ul class="task-list">`)
			for _, it := range blk.Items {
				cls := ""
				box := "☐"
				if it.Checked {
					cls = ` class="done"`
					box = "☑"
				}
				b.WriteString("<li" + cls + "><span class=\"task-box\">" + box + "</span> " + renderRunsHTML(it.Runs) + "</li>")
			}
			b.WriteString("</ul>\n")
		case "table":
			b.WriteString("<table><thead><tr>")
			for _, h := range blk.Header {
				b.WriteString("<th>" + renderRunsHTML(parseExportInline(h)) + "</th>")
			}
			b.WriteString("</tr></thead><tbody>")
			for _, row := range blk.Rows {
				b.WriteString("<tr>")
				for ci := range blk.Header {
					cell := ""
					if ci < len(row) {
						cell = row[ci]
					}
					b.WriteString("<td>" + renderRunsHTML(parseExportInline(cell)) + "</td>")
				}
				b.WriteString("</tr>")
			}
			b.WriteString("</tbody></table>\n")
		}
	}
	return b.String()
}

func docExportHTMLPage(title, bodyHTML string) string {
	return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>` + html.EscapeString(title) + `</title>
<style>
@page { size: A4; margin: 18mm 16mm 18mm 16mm; }
* { box-sizing: border-box; }
body { font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif; color: #1f2329; font-size: 11pt; line-height: 1.75; margin: 0; }
h1.doc-title { font-size: 22pt; margin: 0 0 14pt; line-height: 1.3; }
h1 { font-size: 18pt; margin: 16pt 0 8pt; line-height: 1.35; }
h2 { font-size: 15pt; margin: 14pt 0 7pt; line-height: 1.4; }
h3 { font-size: 13pt; margin: 12pt 0 6pt; line-height: 1.45; }
h4 { font-size: 11.5pt; margin: 10pt 0 5pt; }
p { margin: 5pt 0; white-space: pre-wrap; }
ul, ol { margin: 5pt 0; padding-left: 22pt; }
li { margin: 3pt 0; }
ul.task-list { list-style: none; padding-left: 4pt; }
ul.task-list li.done { color: #6b7280; text-decoration: line-through; }
ul.task-list li.done .task-box { text-decoration: none; display: inline-block; }
.task-box { display: inline-block; width: 14pt; }
blockquote { margin: 8pt 0; padding: 5pt 12pt; border-left: 3pt solid #3370ff; background: #f5f7fa; color: #4b5563; }
pre { background: #f5f6f8; border: 1pt solid #e5e6eb; border-radius: 5pt; padding: 9pt 11pt; font-size: 9.5pt; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
code { font-family: Consolas, Menlo, monospace; background: #f5f6f8; border-radius: 3pt; padding: 1pt 3pt; font-size: 0.92em; }
pre code { background: none; padding: 0; }
a { color: #3370ff; text-decoration: none; }
hr { border: none; border-top: 1pt solid #dcdfe6; margin: 12pt 0; }
table { width: 100%; border-collapse: collapse; margin: 8pt 0; font-size: 10pt; }
th, td { border: 0.75pt solid #c9ced6; padding: 4pt 6pt; text-align: left; vertical-align: top; }
th { background: #f2f4f8; font-weight: 700; }
.mention { color: #3370ff; }
</style></head><body>
<h1 class="doc-title">` + html.EscapeString(title) + `</h1>
` + bodyHTML + `
</body></html>`
}

func sheetHTMLTable(content string) string {
	var data struct {
		Rows  int `json:"rows"`
		Cols  int `json:"cols"`
		Cells map[string]struct {
			V string `json:"v"`
		} `json:"cells"`
	}
	if strings.TrimSpace(content) != "" {
		_ = json.Unmarshal([]byte(content), &data)
	}
	maxR, maxC := 1, 1
	type pos struct{ r, c int }
	values := map[pos]string{}
	for ref, cell := range data.Cells {
		m := regexpCellRef.FindStringSubmatch(strings.ToUpper(ref))
		if m == nil {
			continue
		}
		c := 0
		for _, ch := range m[1] {
			c = c*26 + int(ch-'A'+1)
		}
		c--
		r, _ := strconv.Atoi(m[2])
		r--
		if r < 0 || c < 0 {
			continue
		}
		values[pos{r, c}] = cell.V
		if r+1 > maxR {
			maxR = r + 1
		}
		if c+1 > maxC {
			maxC = c + 1
		}
	}
	var b strings.Builder
	b.WriteString("<table><tbody>")
	for r := 0; r < maxR; r++ {
		b.WriteString("<tr>")
		for c := 0; c < maxC; c++ {
			b.WriteString("<td>" + html.EscapeString(values[pos{r, c}]) + "</td>")
		}
		b.WriteString("</tr>")
	}
	b.WriteString("</tbody></table>")
	return b.String()
}

// ---------------------------------------------------------------------------
// DOCX generation (minimal OOXML package, no external dependency)
// ---------------------------------------------------------------------------

type docxParaOpts struct {
	Size          int // half-points
	Bold          bool
	Before, After int // twips
	Line          int
	IndentLeft    int
	IndentHanging int
	Color         string
	Shade         string
	BorderBottom  bool
}

func xmlEscape(s string) string {
	return html.EscapeString(s)
}

func docxRunXML(r exportRun, opts docxParaOpts) string {
	font := "Calibri"
	if r.Code {
		font = "Consolas"
	}
	var pr strings.Builder
	pr.WriteString(`<w:rFonts w:ascii="` + font + `" w:hAnsi="` + font + `" w:eastAsia="Microsoft YaHei"/>`)
	if r.Bold || opts.Bold {
		pr.WriteString(`<w:b/>`)
	}
	if r.Italic {
		pr.WriteString(`<w:i/>`)
	}
	if r.Underline || r.Link != "" {
		pr.WriteString(`<w:u w:val="single"/>`)
	}
	if r.Strike {
		pr.WriteString(`<w:strike/>`)
	}
	color := ""
	if opts.Color != "" {
		color = opts.Color
	}
	if r.Code {
		color = "333333"
	}
	if r.Link != "" {
		color = "0563C1"
	}
	if color != "" {
		pr.WriteString(`<w:color w:val="` + color + `"/>`)
	}
	size := opts.Size
	if size <= 0 {
		size = 21
	}
	pr.WriteString(`<w:sz w:val="` + strconv.Itoa(size) + `"/><w:szCs w:val="` + strconv.Itoa(size) + `"/>`)
	if r.Code {
		pr.WriteString(`<w:shd w:val="clear" w:color="auto" w:fill="F2F3F5"/>`)
	}
	var run strings.Builder
	run.WriteString("<w:r><w:rPr>")
	run.WriteString(pr.String())
	run.WriteString("</w:rPr>")
	lines := strings.Split(r.Text, "\n")
	for li, line := range lines {
		if li > 0 {
			run.WriteString("<w:br/>")
		}
		if line != "" {
			run.WriteString(`<w:t xml:space="preserve">` + xmlEscape(line) + `</w:t>`)
		}
	}
	run.WriteString("</w:r>")
	return run.String()
}

func docxParagraphXML(runs []exportRun, opts docxParaOpts) string {
	var b strings.Builder
	b.WriteString("<w:p><w:pPr>")
	if opts.BorderBottom {
		b.WriteString(`<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D9D9D9"/></w:pBdr>`)
	}
	if opts.Shade != "" {
		b.WriteString(`<w:shd w:val="clear" w:color="auto" w:fill="` + opts.Shade + `"/>`)
	}
	line := opts.Line
	if line <= 0 {
		line = 300
	}
	b.WriteString(`<w:spacing w:before="` + strconv.Itoa(opts.Before) + `" w:after="` + strconv.Itoa(opts.After) + `" w:line="` + strconv.Itoa(line) + `" w:lineRule="auto"/>`)
	if opts.IndentLeft > 0 || opts.IndentHanging > 0 {
		b.WriteString(`<w:ind w:left="` + strconv.Itoa(opts.IndentLeft) + `"`)
		if opts.IndentHanging > 0 {
			b.WriteString(` w:hanging="` + strconv.Itoa(opts.IndentHanging) + `"`)
		}
		b.WriteString(`/>`)
	}
	b.WriteString("</w:pPr>")
	for _, r := range runs {
		b.WriteString(docxRunXML(r, opts))
	}
	b.WriteString("</w:p>")
	return b.String()
}

func docxTableXML(header []string, rows [][]string) string {
	cols := len(header)
	if cols == 0 {
		return ""
	}
	width := 9360 / cols
	if width < 600 {
		width = 600
	}
	var b strings.Builder
	b.WriteString(`<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>`)
	for _, side := range []string{"top", "left", "bottom", "right", "insideH", "insideV"} {
		b.WriteString(`<w:` + side + ` w:val="single" w:sz="4" w:space="0" w:color="C9CED6"/>`)
	}
	b.WriteString(`</w:tblBorders></w:tblPr><w:tblGrid>`)
	for i := 0; i < cols; i++ {
		b.WriteString(`<w:gridCol w:w="` + strconv.Itoa(width) + `"/>`)
	}
	b.WriteString(`</w:tblGrid>`)
	writeRow := func(cells []string, isHeader bool) {
		b.WriteString("<w:tr>")
		for ci := 0; ci < cols; ci++ {
			cell := ""
			if ci < len(cells) {
				cell = cells[ci]
			}
			b.WriteString(`<w:tc><w:tcPr><w:tcW w:w="` + strconv.Itoa(width) + `" w:type="dxa"/>`)
			if isHeader {
				b.WriteString(`<w:shd w:val="clear" w:color="auto" w:fill="F2F4F8"/>`)
			}
			b.WriteString(`</w:tcPr>`)
			b.WriteString(docxParagraphXML(parseExportInline(cell), docxParaOpts{Size: 20, Bold: isHeader, Before: 30, After: 30, Line: 260}))
			b.WriteString(`</w:tc>`)
		}
		b.WriteString("</w:tr>")
	}
	writeRow(header, true)
	for _, row := range rows {
		writeRow(row, false)
	}
	b.WriteString("</w:tbl>")
	return b.String()
}

func docxDocumentXML(title, content string) string {
	blocks := parseExportBlocks(content)
	var body strings.Builder
	body.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`)
	body.WriteString(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)
	body.WriteString(docxParagraphXML([]exportRun{{Text: title}}, docxParaOpts{Size: 44, Bold: true, Before: 0, After: 240, Line: 320}))
	for _, blk := range blocks {
		switch blk.Kind {
		case "h1":
			body.WriteString(docxParagraphXML(blk.Runs, docxParaOpts{Size: 36, Bold: true, Before: 220, After: 100, Line: 320}))
		case "h2":
			body.WriteString(docxParagraphXML(blk.Runs, docxParaOpts{Size: 30, Bold: true, Before: 180, After: 80, Line: 310}))
		case "h3":
			body.WriteString(docxParagraphXML(blk.Runs, docxParaOpts{Size: 26, Bold: true, Before: 160, After: 60, Line: 300}))
		case "h4":
			body.WriteString(docxParagraphXML(blk.Runs, docxParaOpts{Size: 23, Bold: true, Before: 140, After: 60, Line: 300}))
		case "p":
			body.WriteString(docxParagraphXML(blk.Runs, docxParaOpts{Size: 21, Before: 0, After: 120}))
		case "quote":
			for _, line := range blk.Lines {
				body.WriteString(docxParagraphXML(parseExportInline(line), docxParaOpts{Size: 21, Before: 0, After: 80, IndentLeft: 360, Color: "4B5563"}))
			}
		case "code":
			for _, line := range strings.Split(blk.Text, "\n") {
				body.WriteString(docxParagraphXML([]exportRun{{Text: line, Code: true}}, docxParaOpts{Size: 18, Before: 0, After: 0, Line: 260, IndentLeft: 240, Shade: "F5F6F8"}))
			}
		case "hr":
			body.WriteString(docxParagraphXML(nil, docxParaOpts{Size: 10, Before: 120, After: 120, BorderBottom: true}))
		case "ul":
			for _, it := range blk.Items {
				runs := append([]exportRun{{Text: "•  "}}, it.Runs...)
				body.WriteString(docxParagraphXML(runs, docxParaOpts{Size: 21, Before: 0, After: 60, IndentLeft: 360, IndentHanging: 240}))
			}
		case "ol":
			for idx, it := range blk.Items {
				runs := append([]exportRun{{Text: strconv.Itoa(idx+1) + ".  "}}, it.Runs...)
				body.WriteString(docxParagraphXML(runs, docxParaOpts{Size: 21, Before: 0, After: 60, IndentLeft: 360, IndentHanging: 240}))
			}
		case "task":
			for _, it := range blk.Items {
				box := "☐  "
				if it.Checked {
					box = "☑  "
				}
				runs := append([]exportRun{{Text: box}}, it.Runs...)
				opts := docxParaOpts{Size: 21, Before: 0, After: 60, IndentLeft: 360, IndentHanging: 240}
				if it.Checked {
					opts.Color = "6B7280"
					for i := range runs {
						runs[i].Strike = true
					}
				}
				body.WriteString(docxParagraphXML(runs, opts))
			}
		case "table":
			body.WriteString(docxTableXML(blk.Header, blk.Rows))
			body.WriteString(docxParagraphXML(nil, docxParaOpts{Size: 10, Before: 0, After: 80}))
		}
	}
	body.WriteString(`<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`)
	body.WriteString(`</w:body></w:document>`)
	return body.String()
}

func buildDocx(title, content string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	files := []struct {
		name string
		data string
	}{
		{
			"[Content_Types].xml",
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		},
		{
			"_rels/.rels",
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
		},
		{"word/document.xml", docxDocumentXML(title, content)},
	}
	for _, f := range files {
		w, err := zw.Create(f.name)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		if _, err := w.Write([]byte(f.data)); err != nil {
			_ = zw.Close()
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ---------------------------------------------------------------------------
// PDF generation via headless Chromium
// ---------------------------------------------------------------------------

func findChromeBinary() string {
	if p := strings.TrimSpace(os.Getenv("ETONE_CHROME_PATH")); p != "" {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	candidates := []string{
		`C:\Program Files\Google\Chrome\Application\chrome.exe`,
		`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
		`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
		`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
		`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
		`/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
		`/Applications/Chromium.app/Contents/MacOS/Chromium`,
	}
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		candidates = append(candidates,
			filepath.Join(local, `Google\Chrome\Application\chrome.exe`),
			filepath.Join(local, `Microsoft\Edge\Application\msedge.exe`),
		)
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	for _, name := range []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "msedge"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

func fileURLForPath(absPath string) string {
	slash := filepath.ToSlash(absPath)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	return (&url.URL{Scheme: "file", Path: slash}).String()
}

func buildDocPDF(ctx context.Context, title, bodyHTML string) ([]byte, error) {
	chrome := findChromeBinary()
	if chrome == "" {
		return nil, errNoChrome
	}
	dir, err := os.MkdirTemp("", "etone-pdf-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	htmlPath := filepath.Join(dir, "doc.html")
	pdfPath := filepath.Join(dir, "doc.pdf")
	if err := os.WriteFile(htmlPath, []byte(docExportHTMLPage(title, bodyHTML)), 0o600); err != nil {
		return nil, err
	}
	runCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	args := []string{
		"--headless=new",
		"--disable-gpu",
		"--disable-extensions",
		"--no-first-run",
		"--no-default-browser-check",
		"--no-pdf-header-footer",
		"--no-sandbox",
		"--disable-dev-shm-usage",
		"--print-to-pdf=" + pdfPath,
		"--user-data-dir=" + filepath.Join(dir, "profile"),
		fileURLForPath(htmlPath),
	}
	cmd := exec.CommandContext(runCtx, chrome, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return nil, fmt.Errorf("chrome pdf failed: %v (%s)", err, msg)
	}
	data, err := os.ReadFile(pdfPath)
	if err != nil {
		return nil, fmt.Errorf("read pdf output: %w", err)
	}
	if len(data) == 0 || !bytes.HasPrefix(data, []byte("%PDF")) {
		return nil, errors.New("pdf output is empty or invalid")
	}
	return data, nil
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

func (s *Server) handleExportDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "viewer") {
		writeErr(w, http.StatusForbidden, "你无权导出该内容")
		return
	}
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "md"
	}
	if n.Type == "folder" {
		writeErr(w, http.StatusBadRequest, "文件夹请使用压缩包下载")
		return
	}
	var data []byte
	var filename, contentType string
	switch format {
	case "md":
		if n.Type != "doc" {
			writeErr(w, http.StatusBadRequest, "表格不支持 Markdown 导出")
			return
		}
		data = []byte("# " + n.Title + "\n\n" + n.Content)
		filename = safeFilename(n.Title, ".md")
		contentType = "text/markdown; charset=utf-8"
	case "docx":
		if n.Type != "doc" {
			writeErr(w, http.StatusBadRequest, "表格不支持 Word 导出")
			return
		}
		data, err = buildDocx(n.Title, n.Content)
		if err != nil {
			log.Printf("export docx failed: %v", err)
			writeErr(w, http.StatusInternalServerError, "导出 Word 失败，请稍后重试")
			return
		}
		filename = safeFilename(n.Title, ".docx")
		contentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case "pdf":
		body := ""
		if n.Type == "sheet" {
			body = sheetHTMLTable(n.Content)
		} else {
			body = renderExportBlocksHTML(parseExportBlocks(n.Content))
		}
		data, err = buildDocPDF(ctx, n.Title, body)
		if err != nil {
			if errors.Is(err, errNoChrome) {
				writeErr(w, http.StatusServiceUnavailable, "服务器未安装 Chrome 或 Edge，暂时无法导出 PDF，可先导出 Word 或 Markdown")
				return
			}
			log.Printf("export pdf failed: %v", err)
			writeErr(w, http.StatusInternalServerError, "导出 PDF 失败，请稍后重试")
			return
		}
		filename = safeFilename(n.Title, ".pdf")
		contentType = "application/pdf"
	case "csv":
		if n.Type != "sheet" {
			writeErr(w, http.StatusBadRequest, "仅表格支持 CSV 导出")
			return
		}
		data, err = sheetToCSV(n.Content)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "导出表格失败")
			return
		}
		filename = safeFilename(n.Title, ".csv")
		contentType = "text/csv; charset=utf-8"
	default:
		writeErr(w, http.StatusBadRequest, "不支持的导出格式")
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", mimeAttachment(filename))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func mimeAttachment(filename string) string {
	// RFC 5987 filename* keeps Chinese titles intact in every browser.
	escaped := url.PathEscape(filename)
	return "attachment; filename=\"document\"; filename*=UTF-8''" + escaped
}
