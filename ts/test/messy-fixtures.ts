import { writeFile } from "node:fs/promises";
import path from "node:path";

/** Real-world shaped files that commonly break naive loaders. */
export async function writeMessyFixtures(dir: string): Promise<void> {
  const files: Record<string, string | Buffer> = {
    "latin1.csv": Buffer.from("name,city\nJosé,Málaga\nZoë,Köln\n", "latin1"),
    "semicolon_bom.csv": '﻿id;amount;note\n1;1,5;ok\n2;2,25;"multi\nline"\n3;10;plain\n',
    "ragged.csv": "a,b,c\n1,2,3\n4,5\n6,7,8,9\n10,11,12\n",
    "late_type.csv": "id,val\n" + Array.from({ length: 30000 }, (_, i) => `${i},${i * 2}`).join("\n") + "\n30000,not_a_number\n",
    "empty.csv": "",
    "header_only.csv": "a,b\n",
    "nested.json": JSON.stringify([
      { id: 1, user: { name: "a", tags: ["x", "y"] } },
      { id: 2, user: null },
    ]),
    "inconsistent.ndjson": '{"a":1}\n{"b":"x"}\n{"a":2,"c":true}\n',
    "wide.csv":
      Array.from({ length: 400 }, (_, i) => `column_number_${i}`).join(",") +
      "\n" +
      Array.from({ length: 300 }, (_, r) => Array.from({ length: 400 }, (_, c) => `value_${r}_${c}`).join(",")).join("\n") +
      "\n",
    "long_text.csv": `id,body\n1,"${"lorem ipsum ".repeat(2000)}"\n2,short\n`,
  };
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(path.join(dir, name), content)));
}
