// 查另一个用户的公开云歌单列表（cloudlist.service/v1/get_other_offset_list）
module.exports = (params, useAxios) => {
  const userid = params?.userid || params?.cookie?.userid || 0;
  const token = params?.token || params?.cookie?.token || '';
  const pagesize = Number(params.pagesize || 100);

  const dataMap = {
    ret_empty_list: 0,
    t_userid: params.id,
    change_default_name: 1,
    offset: (Number(params.page || 1) - 1) * pagesize,
    pagesize,
    type: 2,
    support_per: 1,
    support_theme: 1,
    support_pub: 1,
    support_set: 1,
  };

  return useAxios({
    url: '/cloudlist.service/v1/get_other_offset_list',
    method: 'POST',
    encryptType: 'android',
    params: { plat: 1, userid, token },
    data: dataMap,
    cookie: params?.cookie || {},
  });
};
