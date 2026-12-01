// Provider limits need the account to recover before a person continues the same thread.
export function codingFailureReason(detail: string | null | undefined): "provider_quota" | "rate_limit" | "error" {
	if (/quota|usage limit|hit your limit|limit reached|out of credits|no paid credits|insufficient[_ ]quota/i.test(detail ?? "")) return "provider_quota";
	if (/rate.?limit|\b429\b|too many requests/i.test(detail ?? "")) return "rate_limit";
	return "error";
}
