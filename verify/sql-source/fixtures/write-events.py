import datetime
import decimal
import sys

import fastavro

ROWS = 40

SCHEMA = {
    "type": "record",
    "name": "Event",
    "namespace": "verify",
    "fields": [
        {"name": "id", "type": "long"},
        {"name": "name", "type": "string"},
        {"name": "score", "type": "double"},
        {"name": "active", "type": "boolean"},
        {"name": "note", "type": ["null", "string"], "default": None},
        {"name": "kind", "type": {"type": "enum", "name": "Kind", "symbols": ["click", "view", "buy"]}},
        {"name": "big", "type": "long"},
        {"name": "at", "type": {"type": "long", "logicalType": "timestamp-micros"}},
        {"name": "day", "type": {"type": "int", "logicalType": "date"}},
        {
            "name": "price",
            "type": {"type": "bytes", "logicalType": "decimal", "precision": 12, "scale": 2},
        },
    ],
}


def row(i):
    at = datetime.datetime(2026, 2, 1, 8, 30, 0, 250000, tzinfo=datetime.timezone.utc) + datetime.timedelta(minutes=i)
    return {
        "id": i,
        "name": f"event-{i}-é",
        "score": i / 8,
        "active": i % 2 == 0,
        "note": None if i % 5 == 0 else f"note {i}",
        "kind": ["click", "view", "buy"][i % 3],
        "big": 2**60 + i if i % 4 == 0 else i,
        "at": at,
        "day": at.date(),
        "price": decimal.Decimal(i * 137 - 2000) / 100,
    }


with open(sys.argv[1], "wb") as out:
    fastavro.writer(
        out,
        fastavro.parse_schema(SCHEMA),
        [row(i) for i in range(1, ROWS + 1)],
        codec="snappy",
        sync_interval=400,
        sync_marker=bytes(range(16)),
    )
