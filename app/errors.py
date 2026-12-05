class JobError(Exception):
    def __init__(self, code: str, message: str = "", transient: bool = False):
        super().__init__(message or code)
        self.code, self.message, self.transient = code, message or code, transient


class Cancelled(Exception):
    pass
