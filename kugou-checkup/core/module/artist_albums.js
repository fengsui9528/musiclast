// 获取歌手专辑（酷狗歌手页「专辑 N」）
// 接口：POST https://openapi.kugou.com/kmr/v1/author/albums
module.exports = (params, useAxios) => {
  const dataMap = {
    author_id: params.id,
    pagesize: params?.pagesize || 100,
    page: params?.page || 1,
    sort: params?.sort === 'hot' ? 3 : 1, // 3：最热，1：最新
    category: 1,
    area_code: 'all',
  };

  return useAxios({
    url: '/kmr/v1/author/albums',
    method: 'POST',
    data: dataMap,
    encryptType: 'android',
    cookie: params?.cookie || {},
    headers: { 'x-router': 'openapi.kugou.com', 'kg-tid': 36 },
  });
};
