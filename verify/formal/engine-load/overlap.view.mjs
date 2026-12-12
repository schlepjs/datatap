export const title = "Two overlapping runs of one table";

const label = (pc, outcome) =>
  ({
    start: "Not started",
    idle: "Pulling records, no lock",
    open: "Holds the table",
    committing: "Holds the table",
    checkpointed: "Checkpointed",
    done: { loaded: "Loaded", partial: "Partial", failed: "Failed" }[outcome],
  })[pc];

export const state = (v) => ({
  "First run": label(v.pc[1], v.outcome[1]),
  "Second run": label(v.pc[2], v.outcome[2]),
});

const STEP = {
  ReadState: "reads the table's state",
  ClaimTable: "claims the table",
  TakenOver: "finds that another run moved the resume point",
  ClaimStops: "finds a table that is not the one the state describes",
  Fails: "a call fails or the signal fires",
  NextTransaction: "goes on",
  OutOfTime: "the deadline has passed",
};

export const step = (action, _from, to) => {
  const run = Number(action.at(-2));

  if (action.startsWith("CommitLandsButReportsFailure")) {
    return "its commit lands, but the destination reports a failure";
  }

  return action.startsWith("Commit")
    ? to.pc[run] === "done"
      ? "commits the last rows and the cursor"
      : "commits a checkpoint"
    : (STEP[action.slice(0, -3)] ?? null);
};
