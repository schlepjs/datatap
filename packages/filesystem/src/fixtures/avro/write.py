import base64
import datetime
import decimal
import json
import sys

import fastavro

ROWS = 20
SYNC_MARKER = bytes(range(16))

SCHEMA = {
    "type": "record",
    "name": "Event",
    "namespace": "t",
    "fields": [
        {"name": "id", "type": "long"},
        {"name": "small", "type": "int"},
        {"name": "big", "type": "long"},
        {"name": "name", "type": "string"},
        {"name": "score", "type": "double"},
        {"name": "ratio", "type": "float"},
        {"name": "ok", "type": "boolean"},
        {"name": "note", "type": ["null", "string"], "default": None},
        {"name": "kind", "type": {"type": "enum", "name": "Kind", "symbols": ["A", "B", "C"]}},
        {"name": "tags", "type": {"type": "array", "items": "string"}},
        {"name": "attrs", "type": {"type": "map", "values": "long"}},
        {"name": "at_ms", "type": {"type": "long", "logicalType": "timestamp-millis"}},
        {"name": "at_us", "type": {"type": "long", "logicalType": "timestamp-micros"}},
        {"name": "day", "type": {"type": "int", "logicalType": "date"}},
        {
            "name": "price",
            "type": {"type": "bytes", "logicalType": "decimal", "precision": 12, "scale": 2},
        },
        {"name": "raw", "type": "bytes"},
        {"name": "fx", "type": {"type": "fixed", "name": "F4", "size": 4}},
        {"name": "clock", "type": {"type": "long", "logicalType": "time-micros"}},
        {"name": "uid", "type": {"type": "string", "logicalType": "uuid"}},
        {
            "name": "inner",
            "type": {
                "type": "record",
                "name": "Inner",
                "fields": [
                    {"name": "x", "type": "int"},
                    {"name": "y", "type": ["null", "Inner"]},
                ],
            },
        },
    ],
}


def instant(i):
    start = datetime.datetime(2026, 1, 2, 3, 4, 5, 123456, tzinfo=datetime.timezone.utc)
    return start + datetime.timedelta(seconds=i)


def row(i):
    t = instant(i)
    return {
        "id": i,
        "small": -i,
        "big": (2**62 + i) if i % 3 == 0 else -(2**40) - i,
        "name": f"név-{i}-é\U0001f600",
        "score": i / 7,
        "ratio": 0.5 * i,
        "ok": i % 2 == 0,
        "note": None if i % 4 == 0 else f"n{i}",
        "kind": "ABC"[i % 3],
        "tags": [f"t{j}" for j in range(i % 4)],
        "attrs": {**{f"k{j}": j * i for j in range(i % 3)}, **({"__proto__": i} if i % 5 == 0 else {})},
        "at_ms": t,
        "at_us": t,
        "day": t.date(),
        "price": decimal.Decimal(i * 37 - 5000) / 100,
        "raw": bytes([i % 256, 0, 255]),
        "fx": bytes([1, 2, 3, i % 256]),
        "clock": 1_000_000 * i + 7,
        "uid": f"00000000-0000-4000-8000-{i:012d}",
        "inner": {"x": i, "y": {"x": -i, "y": None} if i % 2 else None},
    }


def expected(i):
    t = instant(i)
    value = row(i)
    micros = t.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    millis = t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}000Z"
    return {
        **value,
        "at_ms": millis,
        "at_us": micros,
        "day": t.date().isoformat(),
        "price": f"{value['price']:.2f}",
        "raw": base64.b64encode(value["raw"]).decode(),
        "fx": base64.b64encode(value["fx"]).decode(),
    }


def main(directory):
    parsed = fastavro.parse_schema(SCHEMA)
    for codec in ["null", "deflate", "snappy", "zstandard"]:
        with open(f"{directory}/{codec}.avro", "wb") as out:
            fastavro.writer(
                out,
                parsed,
                [row(i) for i in range(ROWS)],
                codec=codec,
                sync_interval=700,
                sync_marker=SYNC_MARKER,
            )
    with open(f"{directory}/rows.json", "w") as out:
        json.dump([expected(i) for i in range(ROWS)], out, ensure_ascii=False, indent=1)
        out.write("\n")


main(sys.argv[1] if len(sys.argv) > 1 else ".")
