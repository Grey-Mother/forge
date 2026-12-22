import { memorySkillFiles, SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { Mcp } from '../../helpers/constants';
import { readFileSync } from 'fs';
import { join } from 'path';

const file: string = readFileSync(join(__dirname, 'skills', Mcp.SKILL_PATH), 'utf8');

// NOTE: the skill's text alone, for the prompt
export const SKILL: string = file.replace(Mcp.SKILL_FRONTMATTER, '').trim();

// NOTE: the page that clients with MCP Apps draw a card with
export const CARD_PAGE: string = readFileSync(join(__dirname, 'views', 'card.html'), 'utf8');

// NOTE: strict, so a skill that clients would refuse stops forge at its start
export async function loadSkill(): Promise<SkillCatalog> {
  const skills: SkillCatalog = await SkillCatalog.load(
    memorySkillFiles({ [Mcp.SKILL_PATH]: file }),
    {
      strict: true,
    },
  );

  return skills;
}
