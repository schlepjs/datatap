---
"@datatap/filesystem": minor
"datatap": minor
---

`filesystemSource().files()` reads Avro object container files (`.avro`, or `format: "avro"`) with the `null`, `deflate` and `snappy` codecs, one block at a time, so a file does not have to fit in memory. Each field becomes a plain value: a `long` outside the safe integer range is a `bigint`, `bytes` and `fixed` are base64 text, a union is the value that was written, `timestamp-millis`, `timestamp-micros` and `timestamp-nanos` are UTC text with six fraction digits, `date` is `YYYY-MM-DD`, and `decimal` is exact decimal text. A file that is cut short, a damaged block, an invalid schema, another codec or a single Avro message that is not a container file fails the run with an error that names the file. The CRC that follows each snappy block is not checked, and an array or block of zero-width items that is longer than the rest of its block is rejected.
