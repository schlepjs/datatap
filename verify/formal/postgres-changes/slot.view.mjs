export const title = "Without the check: a slot that was dropped and created again";
export const state = (v) => {
  const copied = v.cursor.ours !== 99;
  const f = v.pc.follower;
  const where = copied ? (v.copy.ours.a === v.last.a ? "Copy saved and current" : "Copy saved, one change behind") : "No copy yet";
  const run = f === "idle" ? "no run" : f === "ensure" ? "a copy started" : f === "read" ? "a copy has its slot" : f === "commitCopy" ? "a copy read the table" : "a run follows the slot";
  const slot = v.slot.database === "none" ? "no slot" : `slot at ${v.slot.flushed}`;
  return `${where}, ${run} (${slot}, row changed at ${v.last.a})`;
};
const STEP = { Write: "the source changes", DropSlot: "the user drops the slot", Start: "a run starts", Crash: "the run fails", EnsureSlot: "the copy creates the slot when it is missing", ReadTable: "the copy reads the table", CommitCopy: "the copy is saved", AdvanceToCursor: "the run moves the slot to the saved position", ReadEnd: "the run reads the end of the log", Peek: "the run peeks the slot", CommitChanges: "the run saves what it read" };
export const step = (action) => STEP[action.replace(/\(.*$/, "")] ?? action;
