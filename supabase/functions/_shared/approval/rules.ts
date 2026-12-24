// Which cases a manager's approval or rejection may act on.

export interface DecidableCase {
  status: string;
  case_type: string;
}

/** An SAP difference can be accepted before anyone has counted it. */
const isOpenSapDifference = (c: DecidableCase) =>
  c.case_type === 'SAP_VARIANCE' && ['OPEN', 'ASSIGNED', 'IN_PROGRESS'].includes(c.status);

/**
 * APPROVED means an approval started and did not finish; approving again
 * completes it (the stock entry is recorded once per case).
 */
export function canApprove(c: DecidableCase): boolean {
  return c.status === 'AWAITING_APPROVAL' || c.status === 'APPROVED' || isOpenSapDifference(c);
}

export function canReject(c: DecidableCase): boolean {
  return c.status === 'AWAITING_APPROVAL' || isOpenSapDifference(c);
}
