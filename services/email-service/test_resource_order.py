"""Students get an assignment's resources in the order of the instructor's list."""
import gmail_service


class FakeDoc:
    def __init__(self, data):
        self._data = data

    def to_dict(self):
        return self._data


class FakeDb:
    """assignment_resources as Firestore returns them: by name, "Lecture 10" before "Lecture 9"."""

    def __init__(self, docs, filters=()):
        self._docs = docs
        self._filters = filters

    def collection(self, _name):
        return self

    def where(self, field, _op, value):
        return FakeDb(self._docs, (*self._filters, (field, value)))

    def stream(self):
        return [FakeDoc(doc) for doc in self._docs if all(doc.get(field) == value for field, value in self._filters)]


def _docs(names, **fields):
    return [
        {"course_code": "BIO1", "assignment_code": "HW05", "assignment_name": "Homework 5",
         "resource_type": "Link", "resource_name": name, "link": "https://bio.example.edu/",
         **{field: values[n] for field, values in fields.items()}}
        for n, name in enumerate(names)
    ]


def _names(code, docs):
    found = gmail_service.fetch_assignment_resources(code, "BIO1", db=FakeDb(docs))
    assert all(set(resource) == {"resource_type", "resource_name", "link"} for resource in found)
    return [resource["resource_name"] for resource in found]


def test_resources_follow_the_instructors_list():
    docs = _docs(["Assignment Link", "Ch 9.1", "Lecture 10", "Lecture 9"], position=[0, 1, 3, 2])
    for code in ("HW05", "Homework 5"):  # looked up by code, or else by name
        assert _names(code, docs) == ["Assignment Link", "Ch 9.1", "Lecture 9", "Lecture 10"]


def test_resources_without_positions_stay_as_they_were():
    assert _names("HW05", _docs(["Assignment Link", "Videos", "Lab Guide"])) == ["Assignment Link", "Videos", "Lab Guide"]
