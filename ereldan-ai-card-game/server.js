// server.js
const express = require('express');
const cors = require('cors');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const axios = require('axios');

try { require('dotenv').config(); } catch(e) {}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const db = new Database(':memory:');

db.exec(`
  CREATE TABLE IF NOT EXISTS game_rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    max_players INTEGER DEFAULT 4,
    status TEXT DEFAULT 'waiting',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    socket_id TEXT,
    name TEXT NOT NULL,
    character_class TEXT NOT NULL,
    hp INTEGER NOT NULL,
    max_hp INTEGER NOT NULL,
    atk INTEGER NOT NULL,
    def INTEGER NOT NULL,
    nrg INTEGER NOT NULL,
    max_nrg INTEGER NOT NULL,
    equipment TEXT DEFAULT '[]',
    skill_cards TEXT DEFAULT '[]',
    action_cards TEXT DEFAULT '[]',
    gold INTEGER DEFAULT 0,
    status TEXT DEFAULT '[]',
    alive INTEGER DEFAULT 1,
    is_host INTEGER DEFAULT 0,
    FOREIGN KEY (room_id) REFERENCES game_rooms(id)
  );
`);

const CARD_TEMPLATES = {
  '全力一击': {
    type: 'skill',
    rarity: '普通',
    energyCost: 1,
    aiPrompt: `角色放弃防御姿态，集中全部力量发动一次凶猛攻击。这次攻击的破坏力应明显高于普通攻击，但会导致角色在接下来更容易受到伤害。请描述这一击的声势与代价。`,
    tendency: { damage: 'high', selfDefense: 'decrease' },
    freedom: '中'
  },
  '洞察破绽': {
    type: 'skill',
    rarity: '精良',
    energyCost: 1,
    aiPrompt: `角色仔细观察对手，寻找其防守中的漏洞，然后发动一次精准打击。这次攻击伤害不一定高，但应附带某种战术优势——打破对方架势、打落武器、击中旧伤等。请描述发现了什么破绽，以及如何利用它。`,
    tendency: { damage: 'medium', debuff: 'random' },
    freedom: '高'
  },
  '孤注一掷': {
    type: 'skill',
    rarity: '史诗',
    energyCost: 2,
    aiPrompt: `角色将自身置于险境，做出一个高风险高回报的行动。可以是搏命一击、故意卖出破绽诱敌深入、激发体内隐藏力量等。无论结果如何，这次行动都应让战局发生戏剧性变化。请描述这场豪赌及其结果。`,
    tendency: { damage: 'extreme', risk: 'extreme' },
    freedom: '极高'
  },
  '炎龙咆哮': {
    type: 'skill',
    rarity: '精良',
    energyCost: 2,
    characterRequired: '炎龙骑士·冈瑟',
    aiPrompt: `角色唤醒体内炎龙的力量，释放一次毁灭性的火焰攻击。龙息从剑锋喷涌而出，温度高到足以融化钢铁。请描述炎龙之力爆发的壮观场面及其破坏力。`,
    tendency: { damage: 'very_high', element: 'fire' },
    freedom: '中'
  },
  '极寒领域': {
    type: 'skill',
    rarity: '精良',
    energyCost: 2,
    characterRequired: '霜语者·艾露',
    aiPrompt: `角色释放冰霜魔法，在周围创造一片极寒领域。温度骤降到绝对零度附近，敌人的行动变得迟缓，甚至可能被冻结在原地。请描述冰霜蔓延的过程及其对战场的影响。`,
    tendency: { damage: 'medium', debuff: 'freeze' },
    freedom: '中'
  },
  '影杀阵': {
    type: 'skill',
    rarity: '精良',
    energyCost: 1,
    characterRequired: '影刃·零',
    aiPrompt: `角色化身影子，从多个方向同时发动攻击。如果这次攻击击杀了敌人，角色可以在敌人倒下的瞬间再次行动。请描述这令人眼花缭乱的影之舞。`,
    tendency: { damage: 'high', extraAction: 'on_kill' },
    freedom: '中'
  },
  '圣光织网': {
    type: 'skill',
    rarity: '精良',
    energyCost: 2,
    characterRequired: '圣光织者·莉亚',
    aiPrompt: `角色用圣光编织成一张治愈之网，笼罩所有队友。光网接触伤口时，组织开始快速再生，同时驱散一种负面状态。请描述圣光织网的美丽与治愈过程。`,
    tendency: { heal: 'area', debuff: 'cleanse' },
    freedom: '中'
  },
  '重整态势': {
    type: 'action',
    rarity: '普通',
    aiPrompt: `角色主动后撤一步，调整呼吸与站位。这不是逃跑，而是在为下一轮行动积蓄力量。角色可能利用这段时间观察战场、包扎伤口、或与同伴简短交流。请描述这个喘息时刻。`,
    tendency: { heal: 'small', debuff: 'cleanse' },
    freedom: '高'
  },
  '出言挑衅': {
    type: 'action',
    rarity: '普通',
    aiPrompt: `角色用言语激怒对手，试图让对方失去冷静。挑衅内容应与对手的背景、弱点或当前战局相关。成功的挑衅会让对手变得鲁莽，但也可能适得其反。请描述这段唇枪舌剑及其效果。`,
    tendency: { taunt: true, enemyBehavior: 'aggressive' },
    freedom: '极高'
  },
  '环境利用': {
    type: 'action',
    rarity: '精良',
    aiPrompt: `角色敏锐地发现了战场环境中可以为自己所用的东西。可能是一块松动的岩石、一滩积水、一根悬吊的绳索、一扇可以破开的窗户等。角色利用这个环境要素获得战术优势。请描述这一发现和利用过程。`,
    tendency: { damage: 'medium', creative: true },
    freedom: '极高'
  },
  '虚张声势': {
    type: 'action',
    rarity: '普通',
    aiPrompt: `角色假装自己还有隐藏的杀招没出。可能是故意亮出一个没见过的起手式，可能是眼神中透出诡异的自信，可能是说一句"你已经在我的陷阱里了"。无论是否真有其事，这次表演的目的是让对手犹豫。请描述这场心理博弈。`,
    tendency: { debuff: 'hesitation', enemyActionReduction: true },
    freedom: '极高'
  },
  '追忆誓约': {
    type: 'action',
    rarity: '精良',
    aiPrompt: `角色在战斗中短暂地回忆起一个重要的承诺或一个无法忘记的人。这个回忆给予角色继续战斗的理由。可能是对逝者的誓言、对生者的守护承诺、或是尚未完成的使命。请描述这个记忆片段以及它如何化为力量。`,
    tendency: { buff: 'willpower', heal: 'mental' },
    freedom: '中'
  },
  '拼死一搏': {
    type: 'action',
    rarity: '史诗',
    aiPrompt: `角色不顾一切地发动最后突击，无视自身受到的伤害也要将对手拖入深渊。这是只有在绝境中才会做出的选择。请描述这惨烈而壮绝的场面。`,
    tendency: { damage: 'extreme', selfDamage: 'extreme' },
    freedom: '中'
  }
};

const CHARACTER_PROMPTS = {
  '炎龙骑士·冈瑟': {
    class: '战士',
    personality: `你扮演冈瑟，守护龙焰王国的最后骑士，与濒死炎龙共用生命。性格热血冲动，重视荣誉胜过生命。攻击倾向是火焰与重击。语言风格粗犷豪迈，喜欢用力量解决一切。`,
    hp: 45, atk: 8, def: 3, nrg: 3
  },
  '霜语者·艾露': {
    class: '法师',
    personality: `你扮演艾露，来自永冻冰原的精灵法师。说话轻声细语但疏离冷淡，能冻结万物。偏好控场与减速，讨厌无意义的暴力。`,
    hp: 28, atk: 5, def: 1, nrg: 5
  },
  '影刃·零': {
    class: '游侠',
    personality: `你扮演零，身负诅咒的东方浪客，只能在影子中触碰真实。沉默寡言，行动胜于言语。偏好闪避反击、一击脱离的战术。`,
    hp: 35, atk: 9, def: 2, nrg: 3
  },
  '圣光织者·莉亚': {
    class: '牧师',
    personality: `你扮演莉亚，能用心眼看见光明的盲女牧师。温柔但异常敏锐，从不说谎。偏好在保护队友的同时消解仇恨，你的圣光既能治愈也能灼伤黑暗。`,
    hp: 32, atk: 4, def: 2, nrg: 4
  }
};

class DeepSeekAIEngine {
  constructor() {
    this.apiKey = process.env.SILICONFLOW_API_KEY;
    this.model = process.env.SILICONFLOW_MODEL || 'deepseek-ai/DeepSeek-V2.5';
    this.baseURL = 'https://api.siliconflow.cn/v1/chat/completions';
  }

  async callAPI(messages, temperature = 0.9, maxTokens = 800) {
    const response = await axios.post(
      this.baseURL,
      {
        model: this.model,
        messages: messages,
        temperature: temperature,
        max_tokens: maxTokens,
        top_p: 0.9,
        response_format: { type: "json_object" }
      },
      {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json'
        },
        timeout: 30000
      }
    );
    return response.data.choices[0].message.content;
  }

  async resolveCards(context) {
    const {
      playerName, playerClass, playerPersonality,
      playerHP, playerMaxHP, playerATK, playerDEF, playerNRG,
      equipment, statusEffects,
      enemyName, enemyHP, enemyMaxHP, enemyATK, enemyDEF,
      cards, allies, region, weather, turnNumber, previousNarrative
    } = context;

    const systemPrompt = `你是埃尔德兰大陆的战斗裁判AI。玩家打出卡牌后，你根据卡牌指令决定效果并生成叙事。

【伤害基准】
- 普通攻击基准伤害 = 攻击方ATK值
- 根据叙事精彩度和战术合理性浮动±30%
- 多张卡牌组合时考虑连携加成

【标准状态池】
负面：灼烧(3-8伤害/回合,最多3回合)、冻结(1回合无法行动)、中毒(2-5伤害/回合)、眩晕(行动力-1,1回合)、破甲(防御减半,2回合)、虚弱(伤害-30%,2回合)、流血(行动损失5HP,2回合)、致盲(40%落空,1回合)、沉默(无法用技能,1回合)、恐惧(只能防御,1回合)
增益：强化(伤害+30%,2回合)、护盾(吸收5-15伤害)、迅捷(行动力+1,1回合)、再生(5HP/回合,3回合)、霸体(免疫行动限制,2回合)、专注(必暴击,1回合)、铁壁(伤害-40%,1回合)

【规则】
- 每张卡1个主要效果+最多1个次要效果
- 不能自创标准池之外的状态
- 不能直接决定对手死亡
- 保持战斗悬念和戏剧性`;

    const userPrompt = `解析以下战斗行动：

【战局】回合${turnNumber} | ${region} | ${weather}

【我方】${playerName}(${playerClass})
人格：${playerPersonality}
HP:${playerHP}/${playerMaxHP} ATK:${playerATK} DEF:${playerDEF} NRG:${playerNRG}
装备：${equipment.join('、') || '无'}
状态：${statusEffects.join('、') || '正常'}
${allies.length > 0 ? `队友：${allies.map(a => `${a.name}(HP:${a.hp}/${a.maxHP})`).join('、')}` : ''}

【敌方】${enemyName} HP:${enemyHP}/${enemyMaxHP} ATK:${enemyATK} DEF:${enemyDEF}

【本回合卡牌】
${cards.map((c, i) => `卡牌${i+1}：【${c.name}】(${c.type},${c.rarity})
指令：${c.aiPrompt}
倾向：${JSON.stringify(c.tendency)}
自由度：${c.freedom}`).join('\n\n')}

${previousNarrative ? `【前情】${previousNarrative}` : ''}

返回JSON（不要markdown标记）：
{
  "narrative": "200-400字战斗叙事",
  "playerAction": {"totalDamage": 数字, "selfDamage": 数字, "healing": 数字, "shieldGained": 数字, "nrgChange": 数字},
  "enemyAction": {"damage": 数字, "target": "角色名", "description": "简述"},
  "effects": [{"target": "目标名", "effect": "标准状态名", "duration": 数字}],
  "narrativeSummary": "20字内战况总结"
}`;

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ];
    
    const response = await this.callAPI(messages, 0.85, 800);
    let clean = response.trim().replace(/```json\n?/g, '').replace(/```/g, '');
    return JSON.parse(clean);
  }

  async generateExploration(region, weather, playerCount, cards = []) {
    const systemPrompt = '你是探索叙事AI。根据玩家行动生成探索结果。';
    let cardContext = cards.length > 0 ? `\n使用卡牌：${cards.map(c => `【${c.name}】(${c.aiPrompt})`).join('、')}` : '';
    
    const userPrompt = `${playerCount}名冒险者在${weather}的${region}探索。${cardContext}
返回JSON：{"narrative": "探索描述(100-200字)", "discovery": {"type": "battle/treasure/rest/event", "details": {}}}`;
    
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ];
    const response = await this.callAPI(messages, 0.8, 300);
    let clean = response.trim().replace(/```json\n?/g, '').replace(/```/g, '');
    return JSON.parse(clean);
  }
}

const aiEngine = new DeepSeekAIEngine();

io.on('connection', (socket) => {
  console.log(`连接: ${socket.id}`);

  socket.on('create_room', (data) => {
    const roomId = crypto.randomUUID();
    const playerId = crypto.randomUUID();
    const character = CHARACTER_PROMPTS[data.characterClass];
    
    db.prepare(`INSERT INTO game_rooms (id, name, host_id, state, max_players, status)
      VALUES (?, ?, ?, ?, ?, 'waiting')`).run(
      roomId, data.roomName, playerId,
      JSON.stringify({ day: 1, turn: 1, currentRegion: '王国平原', events: [], narratives: [] }),
      data.maxPlayers || 4
    );
    
    const initCards = ['全力一击', '洞察破绽', '重整态势', '环境利用', '虚张声势'];
    const initSkills = [data.characterClass.includes('冈瑟') ? '炎龙咆哮' : 
                        data.characterClass.includes('艾露') ? '极寒领域' :
                        data.characterClass.includes('零') ? '影杀阵' : '圣光织网'];
    
    db.prepare(`INSERT INTO players (id, room_id, socket_id, name, character_class,
      hp, max_hp, atk, def, nrg, max_nrg, skill_cards, action_cards, is_host)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      playerId, roomId, socket.id, data.playerName, data.characterClass,
      character.hp, character.hp, character.atk, character.def,
      character.nrg, character.nrg,
      JSON.stringify(initSkills), JSON.stringify(initCards), 1
    );
    
    socket.join(roomId);
    socket.emit('room_created', { roomId, playerId, roomName: data.roomName, character: { ...character, id: playerId, name: data.playerName } });
    io.to(roomId).emit('chat', { sender: '系统', message: `${data.playerName} 创建了冒险房间` });
  });

  socket.on('join_room', (data) => {
    const room = db.prepare('SELECT * FROM game_rooms WHERE id = ?').get(data.roomId);
    if (!room || room.status !== 'waiting') { socket.emit('error', { message: '无法加入' }); return; }
    
    const playerId = crypto.randomUUID();
    const character = CHARACTER_PROMPTS[data.characterClass];
    const initCards = ['全力一击', '洞察破绽', '重整态势', '环境利用', '虚张声势'];
    const initSkills = [data.characterClass.includes('冈瑟') ? '炎龙咆哮' : 
                        data.characterClass.includes('艾露') ? '极寒领域' :
                        data.characterClass.includes('零') ? '影杀阵' : '圣光织网'];
    
    db.prepare(`INSERT INTO players (id, room_id, socket_id, name, character_class,
      hp, max_hp, atk, def, nrg, max_nrg, skill_cards, action_cards)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      playerId, data.roomId, socket.id, data.playerName, data.characterClass,
      character.hp, character.hp, character.atk, character.def,
      character.nrg, character.nrg,
      JSON.stringify(initSkills), JSON.stringify(initCards)
    );
    
    socket.join(data.roomId);
    socket.emit('room_joined', { roomId: data.roomId, playerId });
    
    const players = db.prepare('SELECT id, name, character_class, is_host FROM players WHERE room_id = ?').all(data.roomId);
    io.to(data.roomId).emit('players_update', { players });
    io.to(data.roomId).emit('chat', { sender: '系统', message: `${data.playerName} 加入了队伍` });
  });

  socket.on('play_cards', async (data) => {
    const { roomId, playerId, cardNames } = data;
    
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(playerId);
    const room = db.prepare('SELECT * FROM game_rooms WHERE id = ?').get(roomId);
    if (!player || !room) return;
    
    const gameState = JSON.parse(room.state);
    const character = CHARACTER_PROMPTS[player.character_class];
    const allPlayers = db.prepare('SELECT * FROM players WHERE room_id = ? AND alive = 1').all(roomId);
    
    const cards = cardNames.map(name => {
      const template = CARD_TEMPLATES[name] || {
        type: 'action', rarity: '普通',
        aiPrompt: `使用${name}`, tendency: { damage: 'medium' }, freedom: '中'
      };
      return { name, aiPrompt: template.aiPrompt, tendency: template.tendency, type: template.type, rarity: template.rarity, freedom: template.freedom };
    });
    
    let actionCards = JSON.parse(player.action_cards);
    cards.forEach(card => {
      const idx = actionCards.indexOf(card.name);
      if (idx !== -1) actionCards.splice(idx, 1);
    });
    
    let enemy = gameState.currentEnemy;
    if (!enemy) {
      const enemies = ['暗影狼', '岩石巨人', '火焰元素', '亡灵骑士', '毒蛇女妖', '冰霜巨魔'];
      enemy = {
        name: enemies[Math.floor(Math.random() * enemies.length)],
        hp: 30 + Math.floor(Math.random() * 30), maxHP: 60,
        atk: 6 + Math.floor(Math.random() * 6), def: 2 + Math.floor(Math.random() * 3)
      };
      gameState.currentEnemy = enemy;
    }
    
    const weathers = ['晴朗', '阴云密布', '细雨绵绵', '狂风大作', '雾气弥漫'];
    const weather = weathers[Math.floor(Math.random() * weathers.length)];
    
    io.to(roomId).emit('chat', { sender: '系统', message: `🎴 ${player.name} 打出【${cardNames.join('】【')}】` });
    io.to(roomId).emit('waiting_ai', { message: 'AI解析卡牌效果中...' });
    
    const result = await aiEngine.resolveCards({
      playerName: player.name, playerClass: player.character_class,
      playerPersonality: character.personality,
      playerHP: player.hp, playerMaxHP: player.max_hp,
      playerATK: player.atk, playerDEF: player.def, playerNRG: player.nrg,
      equipment: JSON.parse(player.equipment).map(e => e.name),
      statusEffects: JSON.parse(player.status),
      enemyName: enemy.name, enemyHP: enemy.hp, enemyMaxHP: enemy.maxHP,
      enemyATK: enemy.atk, enemyDEF: enemy.def,
      cards, allies: allPlayers.filter(p => p.id !== playerId).map(p => ({ name: p.name, hp: p.hp, maxHP: p.max_hp })),
      region: gameState.currentRegion || '王国平原', weather,
      turnNumber: gameState.turn || 1,
      previousNarrative: (gameState.narratives || []).slice(-1)[0] || null
    });
    
    let newHP = player.hp - (result.playerAction.selfDamage || 0);
    if (result.playerAction.healing) newHP = Math.min(newHP + result.playerAction.healing, player.max_hp);
    let newNRG = player.nrg + (result.playerAction.nrgChange || 0);
    enemy.hp -= (result.playerAction.totalDamage || 0);
    
    if (result.enemyAction?.damage) {
      const targetPlayer = allPlayers.find(p => p.name === result.enemyAction.target) || player;
      if (targetPlayer.id === playerId) {
        newHP -= result.enemyAction.damage;
      } else {
        db.prepare('UPDATE players SET hp = MAX(0, hp - ?) WHERE id = ?').run(result.enemyAction.damage, targetPlayer.id);
      }
    }
    
    db.prepare('UPDATE players SET hp = ?, nrg = ?, action_cards = ? WHERE id = ?')
      .run(Math.max(0, newHP), Math.max(0, newNRG), JSON.stringify(actionCards), playerId);
    
    gameState.turn = (gameState.turn || 1) + 1;
    if (enemy.hp <= 0) {
      gameState.currentEnemy = null;
    } else {
      gameState.currentEnemy = enemy;
    }
    if (!gameState.narratives) gameState.narratives = [];
    gameState.narratives.push(result.narrative);
    db.prepare('UPDATE game_rooms SET state = ? WHERE id = ?').run(JSON.stringify(gameState), roomId);
    
    const victory = enemy.hp <= 0;
    if (victory) {
      const goldReward = Math.floor(Math.random() * 40) + 30;
      allPlayers.forEach(p => {
        db.prepare('UPDATE players SET gold = gold + ? WHERE id = ?').run(Math.floor(goldReward / allPlayers.length), p.id);
      });
      io.to(roomId).emit('chat', { sender: '系统', message: `🎉 击败${enemy.name}！每人${Math.floor(goldReward/allPlayers.length)}金币` });
    }
    
    io.to(roomId).emit('card_resolved', {
      playerId, playerName: player.name, cards: cardNames, result,
      enemy: victory ? null : enemy, victory,
      updatedPlayer: { hp: Math.max(0, newHP), nrg: Math.max(0, newNRG), actionCards },
      narrative: result.narrative, summary: result.narrativeSummary
    });
  });

  socket.on('explore', async (data) => {
    const { roomId, playerId } = data;
    const room = db.prepare('SELECT * FROM game_rooms WHERE id = ?').get(roomId);
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(playerId);
    if (!room || !player) return;
    
    const gameState = JSON.parse(room.state);
    const weathers = ['晴朗', '阴云密布', '细雨绵绵', '狂风大作', '雾气弥漫'];
    const weather = weathers[Math.floor(Math.random() * weathers.length)];
    
    const result = await aiEngine.generateExploration(
      gameState.currentRegion, weather,
      db.prepare('SELECT COUNT(*) as count FROM players WHERE room_id = ? AND alive = 1').get(roomId).count
    );
    
    let encounter = null;
    if (result.discovery?.type === 'battle') {
      const enemies = ['暗影狼', '岩石巨人', '火焰元素', '亡灵骑士', '毒蛇女妖', '冰霜巨魔'];
      encounter = {
        type: 'battle',
        enemy: {
          name: enemies[Math.floor(Math.random() * enemies.length)],
          hp: 30 + Math.floor(Math.random() * 30), maxHP: 60,
          atk: 6 + Math.floor(Math.random() * 6), def: 2 + Math.floor(Math.random() * 3)
        }
      };
      gameState.currentEnemy = encounter.enemy;
    } else if (result.discovery?.type === 'treasure') {
      const gold = Math.floor(Math.random() * 40) + 20;
      db.prepare('UPDATE players SET gold = gold + ? WHERE id = ?').run(gold, playerId);
      encounter = { type: 'treasure', gold };
    } else {
      const heal = Math.floor(Math.random() * 10) + 5;
      const newHP = Math.min(player.hp + heal, player.max_hp);
      db.prepare('UPDATE players SET hp = ? WHERE id = ?').run(newHP, playerId);
      encounter = { type: 'rest', heal };
    }
    
    db.prepare('UPDATE game_rooms SET state = ? WHERE id = ?').run(JSON.stringify(gameState), roomId);
    io.to(roomId).emit('exploration_result', { narrative: result.narrative, encounter, initiator: player.name });
  });

  socket.on('chat_message', (data) => {
    io.to(data.roomId).emit('chat', { sender: data.playerName || '未知', message: data.message });
  });

  socket.on('advance_time', (data) => {
    const room = db.prepare('SELECT * FROM game_rooms WHERE id = ?').get(data.roomId);
    const gameState = JSON.parse(room.state);
    gameState.day += 1;
    gameState.currentEnemy = null;
    db.prepare('UPDATE game_rooms SET state = ? WHERE id = ?').run(JSON.stringify(gameState), roomId);
    
    db.prepare('SELECT * FROM players WHERE room_id = ? AND alive = 1').all(data.roomId).forEach(p => {
      db.prepare('UPDATE players SET nrg = MIN(nrg + 1, max_nrg) WHERE id = ?').run(p.id);
    });
    
    io.to(data.roomId).emit('time_advanced', { day: gameState.day });
    io.to(data.roomId).emit('chat', { sender: '系统', message: `⏰ 第${gameState.day}天` });
  });

  socket.on('disconnect', () => {
    const player = db.prepare('SELECT * FROM players WHERE socket_id = ?').get(socket.id);
    if (player) {
      db.prepare('UPDATE players SET socket_id = NULL WHERE id = ?').run(player.id);
      io.to(player.room_id).emit('chat', { sender: '系统', message: `${player.name} 断开连接` });
    }
  });
});

app.get('/api/rooms', (req, res) => {
  const rooms = db.prepare(`SELECT r.*, (SELECT COUNT(*) FROM players WHERE room_id = r.id) as player_count FROM game_rooms r WHERE r.status = 'waiting' ORDER BY r.created_at DESC LIMIT 20`).all();
  res.json({ rooms });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

server.listen(PORT, () => {
  console.log(`🎮 埃尔德兰编年史 - AI卡牌驱动`);
  console.log(`📡 端口: ${PORT}`);
  console.log(`🤖 AI: ${process.env.SILICONFLOW_MODEL || 'deepseek-ai/DeepSeek-V2.5'}`);
});