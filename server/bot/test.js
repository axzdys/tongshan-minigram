// server/bot/test.js
// 本地自测：不连微信/QQ，直接验证「一句话 → 后端调用 → 回复」。
// 运行：node bot/test.js
// 需要先启动主后端：npm start

const { handleMessage, parseDishList, callApi } = require('./gateway');

const UID = 'bot-test-user';

const CASES = [
  { text: '菜单', uid: UID },
  { text: '今天谁做菜', uid: UID },
  { text: '我点了什么', uid: UID },
  { text: '帮助', uid: UID },
  { text: '红烧肉 2份', uid: UID },
  { text: '红烧肉2份 番茄炒蛋1份 不要糖', uid: UID },
  { text: '随便说点什么', uid: UID },
];

async function main() {
  console.log('=== 解析器单测 ===');
  [
    '红烧肉 2份',
    '红烧肉2份 番茄炒蛋1份 不要糖',
    '两个 蛋炒饭',
    '可乐 3瓶',
    '鱼香肉丝少放辣',
  ].forEach(function (t) {
    console.log(t, '→', JSON.stringify(parseDishList(t)));
  });

  // 建一个测试家庭，这样 /api/menu、/api/orders 能拿到数据
  console.log('\n=== 准备测试家庭 ===');
  try {
    const r = await callApi('/api/family/create', 'POST', { uid: UID, nick: '机器人测试' });
    console.log('家庭:', r && r.family ? r.family.name + ' / 邀请码 ' + r.family.code : JSON.stringify(r).slice(0, 200));
  } catch (e) {
    console.log('建家庭失败（可能已存在）:', e.message);
  }

  console.log('\n=== 端到端（需要主后端在跑）===\n');
  for (const c of CASES) {
    try {
      const r = await handleMessage({ text: c.text, uid: c.uid, nick: '测试员', channel: 'test' });
      console.log('【' + c.text + '】');
      console.log(r.text);
      console.log('─'.repeat(40));
    } catch (e) {
      console.log('【' + c.text + '】出错: ' + e.message + '\n');
    }
  }
}

main();
