// AI-authored bounded roster validation; names and raw input never go to logs.
export function validatePeopleBatch(people) {
    if (!Array.isArray(people) || people.length < 1 || people.length > 200) throw new Error('명단은 한 번에 1~200명을 입력해주세요.');
    const seen = new Set();
    return people.map((person, index) => {
        const error = message => { throw new Error(`${index + 1}번째 학생: ${message}`); };
        if (!person || typeof person !== 'object' || Array.isArray(person) || Object.keys(person).sort().join(',') !== 'label,studentId') error('학생 ID와 표시 이름만 입력해주세요.');
        const { studentId, label } = person;
        if (typeof studentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(studentId)) error('ID는 영문·숫자로 시작하는 1~64자 영문·숫자·_·- 형식입니다.');
        if (seen.has(studentId)) error('입력한 명단 안에서 ID가 중복됩니다.');
        seen.add(studentId);
        if (typeof label !== 'string' || !label.trim() || label.length > 40 || /[\x00-\x1f\x7f]/.test(label)) error('표시 이름은 제어문자 없는 1~40자로 입력해주세요.');
        return { studentId, label: label.trim() };
    });
}
