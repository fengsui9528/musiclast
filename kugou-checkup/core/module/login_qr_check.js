const { srcappid, appid } = require('../util');

// 二维码状态检测
// 0 为二维码过期，1 为等待扫码，2 为待确认，4 为授权登录成功（4 状态码下会返回 token）
// 注意：这里的 appid 决定签发 token 的平台，必须与云歌单接口使用的平台一致（标准版 1005），
// 用 App 身份 1001 签出来的 token 调 cloudlist 会被拒（error_code=20017）。
module.exports = (params, useAxios) => {
  return new Promise((resolve, reject) => {
    useAxios({
      baseURL: 'https://login-user.kugou.com',
      url: '/v2/get_userinfo_qrcode',
      method: 'GET',
      params: {
        plat: 4,
        appid,
        srcappid,
        qrcode: params?.key,
        dev: params?.cookie?.KUGOU_API_DEV,
      },
      encryptType: 'web',
      cookie: params?.cookie || {},
    })
      .then((resp) => {
        if (resp.body?.data?.status == 4) {
          const d = resp.body.data;
          ['token', 'userid', 't1', 'vip_type', 'vip_token'].forEach((k) => {
            if (d[k] !== undefined && d[k] !== null && d[k] !== '') resp.cookie.push(`${k}=${d[k]}`);
          });
        }
        resolve(resp);
      })
      .catch((e) => reject(e));
  });
};
