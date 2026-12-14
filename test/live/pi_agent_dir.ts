/**
 * The pi agent folder the live checks sign in with: the team member's own pi login, found the way pi finds it. The
 * product reads no pi default folder itself (CR-010); the live checks keep that lookup in test code, so a development
 * instance can point at a login with `PI_CODING_AGENT_DIR`.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export function resolvePiAgentDir(env: NodeJS.ProcessEnv): string {
    const configured = env.PI_CODING_AGENT_DIR;
    return configured ? configured : getAgentDir();
}
