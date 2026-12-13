export const title = "One run appends one row to a MySQL table";

const PHASE = {
  setupWait: "Connected, waiting for the setup lock",
  setupUnlock: "Setup lock held, the state table exists",
  waitLock: "Waiting for the table lock",
  staging: "Table lock held, staging rows",
  ensure: "Commit: applying the recorded schema changes",
  start: "Commit: about to START TRANSACTION",
  delete: "Commit: transaction open, emptying the table",
  tombstones: "Commit: transaction open, deleting the tombstoned keys",
  move: "Commit: transaction open, copying the stage",
  state: "Commit: transaction open, writing the state",
  commit: "Commit: about to send COMMIT",
  waitCommit: "COMMIT sent, waiting for the reply",
  dropStage: "Committed, dropping the stage",
  unlock: "Committed, releasing the table lock",
  rollback: "Rolling back",
  rollbackDropStage: "Rolled back, dropping the stage",
  rollbackUnlock: "Rolled back, releasing the table lock",
  killed: "Process killed",
};

const ENDED = {
  ok: "Committed",
  failed: "Failed",
};

export const state = (v) => {
  const run = v.w[1];

  if (run.pc === "done") {
    return run.ambiguous ? "Failed after COMMIT was sent" : ENDED[run.reported];
  }

  if (run.pc === "killed" && v.sess[1] === "gone") {
    return "Process killed, session still open on the server";
  }

  return PHASE[run.pc];
};

export const group = (v) => {
  const run = v.w[1];

  if (run.pc === "killed") {
    return "killed";
  }

  if (run.pc === "done") {
    return run.reported === "ok" ? "committed" : "failed";
  }

  return v.txn[1] ? "open" : v.reply[1] === "ok" ? "landed" : "running";
};

export const colors = {
  running: "blue",
  open: "purple",
  landed: "teal",
  committed: "teal",
  failed: "orange",
  killed: "tan",
};

const STEP = {
  Grant: "the server grants the lock",
  SetupGranted: "GET_LOCK returns, the state table is created",
  SetupUnlock: "RELEASE_LOCK, then GET_LOCK on the table",
  Granted: "GET_LOCK returns, the state row is read",
  Cancel: "the signal fires, the connection is destroyed",
  StageNext: "the batch goes into the temporary stage",
  BeginCommit: "the engine calls commit",
  Ensure: "one recorded schema change is applied",
  Start: "START TRANSACTION",
  Delete: "DELETE FROM the table",
  Tombstones: "DELETE the tombstoned keys",
  Move: "INSERT ... SELECT of the live rows from the stage",
  WriteState: "the state row is written",
  SendCommit: "COMMIT is sent",
  CommitRuns: "the server commits",
  ReplyArrives: "the reply arrives",
  DropStage: "DROP TEMPORARY TABLE",
  Unlock: "RELEASE_LOCK",
  Fail: "a statement fails or the signal fires",
  Rollback: "ROLLBACK",
  RollbackDropStage: "DROP TEMPORARY TABLE",
  RollbackUnlock: "RELEASE_LOCK",
  Kill: "SIGKILL",
  ConnectionDrops: "the connection drops",
  SessionEnds: "the server ends the session",
};

export const step = (action) => STEP[action.replace(/\(.*$/, "")] ?? action;
