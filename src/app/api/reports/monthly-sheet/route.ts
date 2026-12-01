import { db } from "@/db";
import { AuthError, authErrorResponse, requireUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { MONTH_RE } from "@/lib/monthly-sheet";
import { loadMonthlySheet } from "@/lib/monthly-sheet-data";

/**
 * GET /api/reports/monthly-sheet?leader=<entity id>&month=YYYY-MM
 *
 * The figures behind the boss's monthly close sheet for one leader
 * (lib/monthly-sheet-data.ts); the page lays them out (lib/monthly-sheet.ts).
 * Super admin only.
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser();
    if (user.role !== "super_admin") {
      throw new AuthError(403, "Only the super admin can open the monthly sheet");
    }

    const url = new URL(request.url);
    const month = url.searchParams.get("month") ?? "";
    const leaderId = Number(url.searchParams.get("leader"));
    if (!MONTH_RE.test(month)) return jsonError("month must be YYYY-MM");
    if (!Number.isInteger(leaderId) || leaderId <= 0) return jsonError("leader is required");

    const data = await loadMonthlySheet(db, leaderId, month);
    if (!data) return jsonError("Leader not found", 404);
    return Response.json(data);
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
