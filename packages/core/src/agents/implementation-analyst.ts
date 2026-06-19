/**
 * Implementation Analyst agent (Phase 4 — 05-agent-system §Implementation Analyst; roadmap P4-T4).
 * Maps a reference game's design to ENGINE-SPECIFIC implementation notes (required systems, relative
 * complexity, prototype tasks). Guardrail: engine-specific, NO generic filler — every note cites the
 * concrete engine constructs a small studio would actually use (Godot CharacterBody2D/_physics_process/
 * signals; Unity MonoBehaviour/prefabs/ScriptableObject; Roblox ModuleScript/RemoteEvent/server-auth).
 * Deterministic by default; an optional provider can enrich prose but never invents new facts.
 */
import { pool } from '../db/pool.js';
import { capabilityTagsFor } from '../indexers/index-base.js';

export type TargetEngine = 'godot' | 'unity' | 'roblox';

export interface ImplementationNotes {
  engine: TargetEngine;
  notes: string;
  requiredSystems: string[];
  complexity: 'low' | 'medium' | 'high';
  prototypeTasks: Array<{ title: string; hypothesis: string }>;
}

/** Engine-specific construct vocabulary — what makes a note non-generic (cites engine constraints). */
const ENGINE_CONSTRUCTS: Record<TargetEngine, Record<string, string>> = {
  godot: {
    movement: 'a CharacterBody2D/3D driven in _physics_process(delta) with move_and_slide()',
    camera: 'a Camera2D/Camera3D node with smoothing, parented to the player scene',
    inventory: 'a Resource-backed inventory model with exported arrays, instanced via PackedScene',
    dialogue: 'a dialogue ModuleScript-equivalent autoload emitting signals to a CanvasLayer UI',
    ai: 'a state-machine node (or behaviour tree addon) ticked in _physics_process',
    save: 'ConfigFile/ResourceSaver persistence keyed off an autoload singleton',
    procedural_generation: 'FastNoiseLite + a TileMap, generated in a _ready() pass',
    ui: 'Control nodes under a CanvasLayer with theme resources and signals',
    networking: 'Godot high-level multiplayer (ENetMultiplayerPeer) with @rpc-annotated calls',
  },
  unity: {
    movement: 'a MonoBehaviour CharacterController/Rigidbody updated in FixedUpdate',
    camera: 'Cinemachine virtual cameras driven by a follow target',
    inventory: 'ScriptableObject item definitions + a serialized inventory MonoBehaviour',
    dialogue: 'a ScriptableObject dialogue graph rendered by a UI Toolkit/Canvas controller',
    ai: 'a MonoBehaviour state machine or NavMeshAgent for pathfinding',
    save: 'JsonUtility/ScriptableObject persistence under Application.persistentDataPath',
    procedural_generation: 'a job-system/Perlin generator writing to a Tilemap or mesh',
    ui: 'UI Toolkit (UXML/USS) or Canvas with prefab widgets',
    networking: 'Netcode for GameObjects with NetworkBehaviour + server-authoritative RPCs',
  },
  roblox: {
    movement: 'a Humanoid-based controller with a client LocalScript and server validation',
    camera: 'a client camera ModuleScript manipulating workspace.CurrentCamera',
    inventory: 'a shared inventory ModuleScript in ReplicatedStorage with server-owned state',
    dialogue: 'a dialogue ModuleScript driving a ScreenGui, fired via RemoteEvent',
    ai: 'a server ModuleScript using PathfindingService for NPC navigation',
    save: 'DataStoreService wrapped in a server ModuleScript with session locking',
    procedural_generation: 'a server ModuleScript generating parts/terrain on the server',
    ui: 'ScreenGui hierarchies controlled by client LocalScripts',
    networking: 'RemoteEvents/RemoteFunctions with server-authoritative validation',
  },
};

const COMPLEXITY_BY_COUNT = (n: number): 'low' | 'medium' | 'high' =>
  n <= 1 ? 'low' : n <= 3 ? 'medium' : 'high';

/** Derive the capabilities a reference game implies from its factual claims. */
async function impliedCapabilities(gameEntityId: string): Promise<string[]> {
  const claims = (
    await pool.query<{ claim_text: string; normalized_value: unknown }>(
      `SELECT claim_text, normalized_value FROM claims WHERE subject_entity_id = $1 AND claim_class = 'factual'`,
      [gameEntityId],
    )
  ).rows;
  const text = claims.map((c) => `${c.claim_text} ${JSON.stringify(c.normalized_value)}`).join(' ');
  return capabilityTagsFor('', text);
}

/** Produce engine-specific implementation notes for a reference game on the target engine. */
export async function runImplementationAnalyst(
  gameEntityId: string,
  engine: TargetEngine,
): Promise<ImplementationNotes> {
  const caps = await impliedCapabilities(gameEntityId);
  const constructs = ENGINE_CONSTRUCTS[engine];
  const lines: string[] = [];
  const requiredSystems: string[] = [];
  const prototypeTasks: Array<{ title: string; hypothesis: string }> = [];

  for (const cap of caps) {
    const how = constructs[cap];
    if (!how) continue;
    requiredSystems.push(cap);
    lines.push(`- ${cap}: implement with ${how}.`);
    prototypeTasks.push({
      title: `Greybox ${cap} on ${engine}`,
      hypothesis: `A ${engine} ${cap} system built as ${how} reproduces the reference's feel cheaply.`,
    });
  }

  if (lines.length === 0) {
    // No capability cue extracted — be honest rather than emit generic filler.
    lines.push(
      `No concrete capability cues were extracted from the evidence; gather gameplay footage before an ${engine} spike.`,
    );
  }

  const notes = `Engine: ${engine}.\n${lines.join('\n')}`;
  return {
    engine,
    notes,
    requiredSystems,
    complexity: COMPLEXITY_BY_COUNT(requiredSystems.length),
    prototypeTasks,
  };
}
