# Synthetic paging measurement

One local run on 2026-10-04 using native Node 24.19.0, without Bun emulation.
The command was the absolute Node executable followed by
`vendor/dsh-session-persistence-jsonl/tests/history-benchmark.ts`; child processes
inherit that Node executable. The earlier sample used Bun 1.4.2 and must not be
read as a Node measurement. The table below supersedes that sample. The fixture
has 4,000 ignorable events with approximately 2 KiB of repetitive payload each.
No model is called. Each measured operation reads the final 10 events.

| Encoding | Official fresh open + read | First indexed metadata + range | Indexed warm | Indexed fresh process |
| --- | ---: | ---: | ---: | ---: |
| none | 56.01 ms | 816.44 ms | 9.02 ms | 9.32 ms |
| zstd | 64.01 ms | 912.42 ms | 5.46 ms | 7.67 ms |

CPU time for the same four stages was 88.55 / 679.34 / 7.43 / 9.01 ms
for none, and 96.52 / 787.00 / 4.37 / 8.23 ms for zstd.

First indexing is slower. The benefit is bounded repeated reads and no retained
full decoded transcript in the paging path, not a first-open speedup.

- Plain original: 8,560,773 bytes; first build physically reads 51,370,360 source
  bytes including the released validators' repeated disk-backed passes. It
  decodes 4,000 physical events once; subsequent validation/recovery parses rows
  again without retaining the whole event array
- Zstd original: 18,909 bytes; first build reads 23,216 source bytes including
  structural header probes and boundary anchor. Validation then reads the
  decompressed derived body in bounded-memory passes
- Warm 10-row page: 21,410 event-body bytes, 336 offset/digest bytes and about
  2.4 KiB metadata. For none, those body bytes are reads of the original log;
  for zstd, they are reads of its derived body and no compressed source bytes
  are needed while the source revision stays unchanged
- Plain derived storage: approximately 161 KiB in 3 files, without a body copy
- Zstd derived storage: approximately 8.72 MB in 4 files, including its one
  decompressed body. This highly compressible synthetic input exaggerates the
  original-to-derived disk ratio

Official rc.2 fresh `open('read')` performs its complete validated restore, so it
decodes all 4,000 events even for a 10-event read. Its source whole-file read is
visible in the pinned `readStableJsonlFile` implementation; exact official syscall
byte counts were not separately instrumented in this run. Cold/warm timings above
are measured, not extrapolated. Absolute timings vary by machine and cache state.
No RSS reduction, production workload result, or scale guarantee is claimed.
