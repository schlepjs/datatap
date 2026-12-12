export const title = "One run of one resource, with another run on the same table";

const ENDED = {
  loaded: "Resolved: loaded",
  partial: "Resolved: partial",
  failed: "Rejected: RunError",
};

const PHASE = {
  start: "Reading the table's state",
  idle: "Pulling records, no lock",
  open: "Table claimed, writing rows",
  committing: "Committing rows and state together",
  checkpointed: "Checkpoint committed",
};

export const state = (v) => (v.pc[1] === "done" ? ENDED[v.outcome[1]] : PHASE[v.pc[1]]);

export const group = (v) =>
  v.pc[1] !== "done" ? "running" : v.outcome[1] === "failed" ? "rejected" : "resolved";

export const colors = { running: "blue", resolved: "teal", rejected: "orange" };

const STEP = {
  ReadState: "the state is read",
  ClaimTable: "claims the table [the stored progress is the one it expects]",
  TakenOver: "claims the table [another run moved the progress], rollback",
  ClaimStops: "claims the table [the table is not the one the state describes], the run fails",
  Checkpoint: "a position is worth a checkpoint",
  StreamEnds: "the source has no more records",
  Fails: "a call fails or the signal fires, rollback",
  NextTransaction: "the run goes on",
  OutOfTime: "the deadline has passed",
};

export const step = (action, _from, to) =>
  !action.endsWith("(1)")
    ? null
    : action.startsWith("CommitLandsButReportsFailure")
      ? "the commit lands, but the destination reports a failure"
      : action.startsWith("Commit")
        ? to.pc[1] === "done"
          ? "the commit lands with the new cursor"
          : "the commit lands with a resume point"
        : (STEP[action.slice(0, -3)] ?? null);
