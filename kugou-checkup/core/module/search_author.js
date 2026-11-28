// 搜索歌手（按歌单名找 author_id）
// 接口：GET /v1/search/author
module.exports = (params, useAxios) => {
  const dataMap = {
    keyword: params?.keyword || '',
    page: params?.page || 1,
    pagesize: params?.pagesize || 10,
  };

  return useAxios({
    url: '/v1/search/author',
    method: 'GET',
    params: dataMap,
    encryptType: 'android',
    headers: { 'x-router': 'complexsearch.kugou.com' },
    cookie: params?.cookie || {},
  });
};
