export const title = "Old protocol: a first run drops and recreates the slot";
const lastRow = (v) => v.lastRow;
export const state = (v) => {
  const copied = v.cursor.ours !== 99;
  const f = v.pc.follower;
  const where = copied ? (v.copy.ours === lastRow(v) ? "Copy saved and current" : "Copy saved, one change behind") : f === "idle" ? "No copy yet" : f === "ensure" ? "App's first run started" : f === "read" ? "App's first run has its slot" : "App's first run read the table";
  const slot = v.slot.database === "none" ? "no slot" : `slot at ${v.slot.flushed}`;
  return `${where} (${slot}, row changed at ${lastRow(v)})`;
};
const STEP = { Write: "the row changes in the source", Start: null, EnsureSlot: "a first run creates the slot, or drops and recreates it", ReadTable: "a first run reads the table", CommitCopy: "a first run saves its copy", AdvanceToCursor: "a later run moves the slot to the saved position", Peek: "a later run peeks the slot", CommitChanges: "a later run saves the changes" };
export const step = (action, from, to) => {
  const name = action.replace(/\(.*$/, "");
  const who = /"(\w+)"/.exec(action)?.[1];
  const label = STEP[name];
  if (label === null) return who === "stray" ? "a stray first run starts" : "the app's run starts";
  if (label === undefined) return action;
  return who === undefined ? label : label.replace(/^a /, who === "stray" ? "the stray " : "the app's ");
};
