import { Bot as MineflayerBot } from 'mineflayer';
import { Vec3 } from 'vec3';

const EYE_HEIGHT = 1.62;
const ENDERMAN_EYE_HEIGHT = 2.55;
/** Endermen feel a look from up to here. */
const FEELS_FROM = 64;
/** The game takes it as a look when the cosine of the angle is above 1 - 0.025 / distance. This is four times that. */
const TOLERANCE = 0.1;
/** Degrees. Past every angle the tolerance covers from two blocks on. */
const LOOK_DOWN = 30;
const LOWEST = 90;

interface LookPacket { yaw?: number; pitch?: number; onGround?: boolean; flags?: object }

/**
 * Looks at the ground whenever the head would face an enderman. A bot runs with
 * its head level, which from afar is looking it in the eye, and it always wins.
 * Only what the server is told changes: whoever is digging or walking does not notice.
 */
export function avertEyes(mfBot: MineflayerBot): void {
  const client = mfBot._client as unknown as { write(name: string, packet: LookPacket): void };
  const write = client.write.bind(client);
  let told: { yaw: number; pitch: number } | null = null;
  const lower = (pitch: number) => Math.min(LOWEST, pitch + LOOK_DOWN);

  client.write = (name, packet) => {
    const { yaw, pitch } = packet ?? {};
    if ((name !== 'look' && name !== 'position_look') || yaw === undefined || pitch === undefined) return write(name, packet);
    told = { yaw, pitch: mfBot.entity?.position && isStaring(mfBot, yaw, pitch) ? lower(pitch) : pitch };
    write(name, { ...packet, ...told });
  };
  // An enderman may also walk into a look that has not moved
  mfBot.on('physicsTick', () => {
    if (!told || !isStaring(mfBot, told.yaw, told.pitch)) return;
    told.pitch = lower(told.pitch);
    const onGround = mfBot.entity.onGround;
    write('look', { ...told, onGround, flags: { onGround, hasHorizontalCollision: undefined } });
  });
}

function isStaring(mfBot: MineflayerBot, yaw: number, pitch: number): boolean {
  const [turn, tilt] = [yaw * Math.PI / 180, pitch * Math.PI / 180];
  const view = new Vec3(-Math.sin(turn) * Math.cos(tilt), -Math.sin(tilt), Math.cos(turn) * Math.cos(tilt));
  const eye = mfBot.entity.position.offset(0, EYE_HEIGHT, 0);
  return Object.values(mfBot.entities).some(e => {
    if (e.name !== 'enderman') return false;
    const towards = e.position.offset(0, ENDERMAN_EYE_HEIGHT, 0).minus(eye);
    const distance = towards.norm();
    return distance > 0 && distance < FEELS_FROM && view.dot(towards) / distance > 1 - TOLERANCE / distance;
  });
}
