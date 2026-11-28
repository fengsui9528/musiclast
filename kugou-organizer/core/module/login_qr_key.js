const { srcappid, appid } = require('../util');

// 二维码 key 生成接口
// 出码端与二维码内容必须用同一个 appid，否则扫码后酷狗认不出是哪一端，登录结果会缺账号编号。
// 这里统一用当前平台的 appid（标准版 1005），与云歌单接口校验 token 的平台保持一致。
module.exports = (params, useAxios) => {
  return useAxios({
    baseURL: 'https://login-user.kugou.com',
    url: '/v2/qrcode',
    method: 'GET',
    params: {
      appid,
      type: 1,
      plat: 4,
      qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${appid}&`,
      srcappid,
    },
    encryptType: 'web',
    cookie: params?.cookie || {},
  });
};
