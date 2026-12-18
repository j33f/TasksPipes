import { describe, expect, it } from "vitest";
import { ZipWriter } from "./zip.js";
import { readXlsx, scanXml, serialDate } from "./xlsx.js";
import { isZip, unzip } from "./unzip.js";

const zip = (files: Record<string, string | Buffer>) => {
  const z = new ZipWriter();
  const parts = Object.entries(files).map(([name, content]) => z.file(name, content));
  return Buffer.concat([...parts.flat(), ...z.end()]);
};

/** A workbook as Excel writes it: shared strings, date styles, two sheets. */
const workbook = () => zip({
  "[Content_Types].xml": "<Types/>",
  "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="r"><workbookPr/><sheets>
    <sheet name="Tâches" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
    <Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Title</t></si><si><t>Due</t></si><si><r><t>Écrire </t></r><r><t xml:space="preserve">le plan &amp; co</t></r><rPh><t>x</t></rPh></si></sst>`,
  "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="&quot;d&quot;0.00"/></numFmts>
    <cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/><xf numFmtId="165"/></cellXfs></styleSheet>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Done</t></is></c></row>
    <row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" s="1"><v>46010</v></c><c r="C3" s="3"><v>2.5</v></c><c r="D3" t="b"><v>1</v></c></row>
    <row r="4"><c r="B4" s="2"><v>46010.5</v></c><c r="C4" t="e"><v>#N/A</v></c></row>
  </sheetData></worksheet>`,
  "xl/worksheets/sheet2.xml": "<worksheet><sheetData/></worksheet>",
});

describe("Excel workbooks", () => {
  it("read as lines of text, dates as dates", () => {
    const [sheet, empty] = readXlsx(workbook());
    expect(sheet.name).toBe("Tâches");
    expect(sheet.rows).toEqual([
      ["Title", "Due", "", "Done"],
      [],
      ["Écrire le plan & co", "2025-12-19", "2.5", "TRUE"],
      ["", "2025-12-19T12:00"],
    ]);
    expect(empty).toEqual({ name: "Empty", rows: [] });
  });

  it("refuse what is not a workbook", () => {
    expect(() => readXlsx(zip({ "a.txt": "x" }))).toThrow("This is not an Excel workbook (.xlsx)");
    expect(() => readXlsx(Buffer.from("not a zip"))).toThrow("damaged");
  });

  it("count days from 1900, or 1904", () => {
    expect(serialDate(45658)).toBe("2025-01-01");
    expect(serialDate(45658, true)).toBe("2029-01-02");
  });

  it("are scanned once, without regular expressions over the document", () => {
    const seen: string[] = [];
    scanXml(`<a x="1"><!-- <b> --><![CDATA[<c>]]>&lt;d&gt;<e/></a>`, {
      open: (n, attrs) => seen.push(`open ${n} ${JSON.stringify(attrs)}`), close: (n) => seen.push(`close ${n}`), text: (t) => seen.push(`text ${t}`),
    });
    expect(seen).toEqual(['open a {"x":"1"}', "text <c>", "text <d>", "open e {}", "close e", "close a"]);
    // An unclosed tag ends the scan at once.
    const start = Date.now();
    scanXml("<c".repeat(200_000), {});
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("zip archives read", () => {
  it("give their files", () => {
    const files = unzip(zip({ "a.txt": "hello", "dir/b.txt": "world".repeat(100) }));
    expect(files.get("a.txt")!.toString()).toBe("hello");
    expect(files.get("dir/b.txt")!.toString()).toBe("world".repeat(100));
    expect(isZip(zip({ "a.txt": "x" }))).toBe(true);
    expect(isZip(Buffer.from("PK"))).toBe(false);
  });

  it("only those wanted", () => {
    expect([...unzip(zip({ "a.txt": "1", "b.txt": "2" }), (n) => n === "b.txt").keys()]).toEqual(["b.txt"]);
  });

  it("refuse an entry larger than allowed, or lying about its size", () => {
    const big = zip({ "big.txt": Buffer.alloc(100_000, "a") });
    expect(() => unzip(big, undefined, { maxEntry: 1000 })).toThrow("too large");
    // The central directory says 10 bytes; the data inflates to much more.
    const lying = Buffer.from(big);
    const central = lying.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    lying.writeUInt32LE(10, central + 24);
    expect(() => unzip(lying)).toThrow("damaged");
  });
});
