import assert from 'node:assert/strict';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createPaseoApi } from '@getpaseo/client';
import { createHostClient } from '@getpaseo/client/node';

const [phase, listen, repository, piHome, savedAgent] = process.argv.slice(2);
assert(phase && listen && repository && piHome);
const client = createHostClient(listen, { clientId: 'native-retention-acceptance' });
const api = createPaseoApi(client);
const firstPrompt = 'Keep the original conversation visible.';
const expectedResponse = 'Scripted conversation retention response.';

async function createChat(branchName: string) {
  const workspace = await api.workspaces.create({
    source: { kind: 'worktree', cwd: repository, baseBranch: 'main', branchName },
  });
  const directory = workspace.directory;
  assert(directory, 'Paseo did not report the managed worktree');
  const agent = await workspace.agents.create({
    config: { provider: 'pi/ollama/retention-fixture' },
    env: { PI_CODING_AGENT_DIR: piHome, LTCOOK_AGENT_API_TOKEN: 'old-fixture-launch-token' },
  });
  const persistence = (await agent.refresh())?.agent.persistence;
  assert(persistence?.sessionId && typeof persistence.nativeHandle === 'string');
  const nativePath = persistence.nativeHandle;
  const session = SessionManager.create(directory, path.dirname(nativePath), {
    id: persistence.sessionId,
  });
  const timestamp = Date.now();
  session.appendModelChange('ollama', 'retention-fixture');
  session.appendMessage({ role: 'user', content: firstPrompt, timestamp });
  session.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: expectedResponse }],
    api: 'openai-completions',
    provider: 'ollama',
    model: 'retention-fixture',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp,
  });
  const written = session.getSessionFile();
  assert(written);
  if (written !== nativePath) await rename(written, nativePath);
  return { agentId: agent.id, directory };
}

try {
  await client.connect();
  if (phase === 'create') {
    const chat = await createChat('retained-chat');
    await writeFile(path.join(chat.directory, 'uncommitted.txt'), 'Keep working copy changes.\n');
    console.log(JSON.stringify(chat));
  } else {
    assert.equal(phase, 'reopen');
    assert(savedAgent);
    const old = api.agents.ref(savedAgent);
    const history = await old.timeline.refetch({ projection: 'canonical', limit: 0 });
    const text = JSON.stringify(history.entries);
    assert(text.includes(firstPrompt) && text.includes(expectedResponse), text);
    await createChat('fresh-chat');
    console.log(JSON.stringify({ result: 'passed' }));
  }
} finally {
  client.close();
}
