// `where` names the request. It must never include a session token or cards.
export function logError(where: string, error: unknown) {
    console.error(`${new Date().toISOString()} ${where}:`, error instanceof Error ? error.stack : error);
}
