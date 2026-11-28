// 获取歌手单曲（酷狗歌手页「单曲 N」对应的全量音源）
// 接口：POST https://openapi.kugou.com/kmr/v1/audio_group/author
const { appid, clientver, signParamsKey } = require('../util');

module.exports = (params, useAxios) => {
  const clienttime = Math.floor(new Date().getTime() / 1000);
  const mid = params?.cookie?.KUGOU_API_MID;

  const dataMap = {
    appid,
    clientver,
    mid,
    clienttime,
    key: signParamsKey(clienttime),
    author_id: params.id,
    pagesize: params?.pagesize || 100,
    page: params?.page || 1,
    sort: params?.sort === 'hot' ? 1 : 2, // 1：最热，2：最新
    area_code: 'all',
  };

  return useAxios({
    baseURL: 'https://openapi.kugou.com',
    url: '/kmr/v1/audio_group/author',
    method: 'POST',
    data: dataMap,
    encryptType: 'android',
    cookie: params?.cookie || {},
    headers: { 'x-router': 'openapi.kugou.com', 'kg-tid': 220 },
  });
};
